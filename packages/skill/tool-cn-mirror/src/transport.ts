/** Anonymous, bounded HTTPS downloads of pinned managed tool artifacts. */

import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, rename, rm, rmdir } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http'
import https from 'node:https'
import { isAbsolute, join, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import Schema from '@deepseek-ai/schemastery'
import { MirrorHealth } from './health.ts'
import type { MirrorFailure } from './health.ts'
import { publishDirectory, sameDirectory } from './publish-directory.ts'
import { openStage, sealStage, validator, type Checkpoint } from './resume.ts'
import { readPinned, sameFile } from './store.ts'
import type { Progress, Source, Target, ToolId } from './types.ts'

/** Validated Host download settings and defaults. */
export interface DownloadConfig {
  /** Milliseconds allowed to obtain an HTTPS response. */
  readonly connectTimeoutMs: number
  /** Maximum milliseconds between response chunks. */
  readonly idleTimeoutMs: number
  /** Overall download budget in milliseconds, including retries. */
  readonly totalTimeoutMs: number
  /** Milliseconds to retain recent source health observations. */
  readonly healthWindowMs: number
  /** Maximum simultaneous initial HTTPS requests. */
  readonly probeConcurrency: number
  /** Body bytes to compare before choosing a mirror for a large file. */
  readonly probeBytes: number
  /** Milliseconds to collect a sample and to reassess slow transfers. */
  readonly slowWindowMs: number
  /** Largest acceptable download in bytes. */
  readonly maxAssetBytes: number
}

const milliseconds = Schema.number().step(1).min(1).max(2_147_483_647)

/** Native Loader schema for the Host's managed tool download settings. */
export const downloadConfig: Schema<Partial<DownloadConfig>, DownloadConfig> = Schema.object({
  connectTimeoutMs: milliseconds.default(8_000),
  idleTimeoutMs: milliseconds.default(20_000),
  totalTimeoutMs: milliseconds.default(600_000),
  healthWindowMs: milliseconds.default(900_000),
  probeConcurrency: Schema.number().step(1).min(1).max(5).default(5),
  probeBytes: Schema.number().step(1).min(1).max(1024 * 1024).default(256 * 1024),
  slowWindowMs: milliseconds.default(2_000),
  maxAssetBytes: Schema.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(512 * 1024 ** 2),
})

/** Expected artifact and optional capability used to group mirror observations. */
export interface Download {
  readonly key: string
  readonly sources: readonly Source[]
  readonly bytes: number
  readonly sha256: string
  /** Wheel basename to retain in its own digest directory for a local pip install. */
  readonly wheelFilename?: string
  /** Exact permissible response media types for a pinned public file. */
  readonly contentTypes?: readonly string[]
  /** Keep an interrupted archive across invocations, keyed by its expected digest and size. */
  readonly resume?: boolean
  /** Rank the mirrors as a group and contact the final, official source only if they fail. */
  readonly orderedSources?: boolean
  readonly scope?: { readonly target: Target; readonly tool: ToolId; readonly resource: string }
}

// GitHub's public tree API identifies a raw file by the Git object hash, never by a release archive hash.
type Resource = Download | (Omit<Download, 'sha256' | 'wheelFilename'> & { gitBlob: string; wheelFilename?: never })

/** Mirror downloads and observations managed by a single Host. */
export interface Transport {
  /**
   * Verify a cached artifact or publish a complete, newly verified download.
   * @param item - Pinned artifact, with URLs from the selected catalog.
   * @param signal - Cancellation of the download and its probes.
   * @param notify - Receives download and verification updates.
   * @param options - Explicit refresh bypasses a valid cached file to check the current source.
   * @returns Absolute cache path. On Windows, a locked entry can be reused only after revalidation.
   * @throws {HarnessError} If the artifact exceeds a limit, sources fail, or local file access fails.
   */
  fetchVerified(
    item: Download, signal: AbortSignal, notify: (progress: Progress) => void, options?: { refresh: true },
  ): Promise<string>
}

class MirrorFault extends HarnessError {
  constructor(
    readonly kind: MirrorFailure,
    readonly retryable = false,
    readonly retryAt = 0,
  ) {
    super(`Mirror request failed (${kind}).`, 'MANAGED_DOWNLOAD_REMOTE')
  }
}

type DiagnosticResource = Pick<Download, 'key' | 'scope' | 'sources'>

interface SourceDiagnostic {
  readonly category: 'no-observation' | 'success' | MirrorFailure
  readonly host: string
  readonly elapsedMs: number | null
  readonly verification: 'not-checked' | 'verified' | 'mismatch'
}

interface ManagedTransport extends Transport {
  /** Verify GitHub tree entries with Git's blob framing, or release bytes with SHA-256. */
  fetchVerified(
    item: Resource, signal: AbortSignal, notify: (progress: Progress) => void, options?: { refresh: true },
  ): Promise<string>
  /**
   * Read observations for the supplied pinned resource without probing.
   * @param item - Pinned resource identity and permitted source URLs.
   * @returns Status and duration for each configured source, identified by hostname.
   */
  diagnostics(item: DiagnosticResource): SourceDiagnostic[]
}

interface SourceChoice {
  readonly source: Source
  readonly healthKey: string
}

interface Sample {
  readonly response: IncomingMessage
  readonly bytesPerMs: number
}

function fastestSample(samples: ReadonlyMap<SourceChoice, Sample>) {
  let best: { choice: SourceChoice; bytesPerMs: number } | undefined
  for (const [choice, { response, bytesPerMs }] of samples) {
    if (response.readable && (!best || bytesPerMs > best.bytesPerMs)) best = { choice, bytesPerMs }
  }
  return best
}

interface ResumablePart {
  readonly bytes: number
  readonly url: string
  readonly etag: string
}

interface Connection {
  readonly response: IncomingMessage
  close(): Promise<void>
}

interface Transfer extends Connection {
  readonly url: URL
  readonly started: number
  readonly offset: number
  readonly etag: string | undefined
}

type Probe = { readonly transfer: Transfer } | { readonly fault: MirrorFault }

function reportLocalFailure(code: string, message: string, cause: unknown): HarnessError {
  return new HarnessError(message, code, { cause })
}

async function disk<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (cause) {
    throw reportLocalFailure('MANAGED_DOWNLOAD_DISK', 'Could not access the managed tool download cache.', cause)
  }
}

function nodeCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code
  return undefined
}

function isTlsFailure(error: unknown): boolean {
  const code = nodeCode(error) ?? ''
  return /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/u.test(code)
}

async function connect(
  url: URL,
  headers: OutgoingHttpHeaders,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Connection> {
  signal.throwIfAborted()
  const timeout = new AbortController()
  const requestSignal = AbortSignal.any([signal, timeout.signal])
  const pending = Promise.withResolvers<IncomingMessage>()
  const request = https.get(url, { agent: false, rejectUnauthorized: true, headers, signal: requestSignal }, (response) => {
    // A second probe can receive a connection error while its body is still paused.
    response.on('error', () => undefined)
    pending.resolve(response)
  })
  request.on('error', pending.reject)
  const closed = new Promise<void>(resolve => request.once('close', () => {
    pending.reject(new MirrorFault('network', true))
    resolve()
  }))
  const close = async () => {
    request.destroy()
    await closed
  }
  const timer = setTimeout(() => { timeout.abort() }, timeoutMs)
  try {
    return { response: await pending.promise, close }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    if (timeout.signal.aborted) throw new MirrorFault('connect-timeout', true)
    if (isTlsFailure(error)) throw new MirrorFault('tls')
    throw new MirrorFault('network', true)
  } finally {
    clearTimeout(timer)
  }
}

function sourceUrl(raw: string, base?: URL): URL {
  const url = URL.parse(raw, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new MirrorFault('redirect')
  }
  return url
}

function strongEtag(response: IncomingMessage): string | undefined {
  const { etag } = response.headers
  if (response.headersDistinct.etag?.length === 1 && etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(etag)) {
    return etag
  }
  return undefined
}

function retryAfterMs(value: string | undefined): number {
  if (value === undefined) return 0
  if (/^[0-9]+$/u.test(value)) return Number(value) * 1_000
  const date = Date.parse(value)
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now())
}

function transferOffset(response: IncomingMessage, partial: ResumablePart | undefined, item: Resource): number {
  const { statusCode, headers } = response
  const { bytes, contentTypes } = item
  if (statusCode === 429) {
    throw new MirrorFault('rate-limited', true, performance.now() + retryAfterMs(headers['retry-after']))
  }
  if (statusCode !== 200 && statusCode !== 206) {
    throw new MirrorFault('status', statusCode === 408 || (statusCode !== undefined && statusCode >= 500))
  }
  const contentType = headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  const encoding = headers['content-encoding']?.trim().toLowerCase()
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml' || (encoding && encoding !== 'identity')) {
    throw new MirrorFault('response')
  }
  if (contentTypes && (!contentType || response.headersDistinct['content-type']?.length !== 1
    || !contentTypes.includes(contentType))) throw new MirrorFault('response')
  let offset = 0
  if (statusCode === 206) {
    if (!partial || strongEtag(response) !== partial.etag
      || headers['content-range'] !== `bytes ${partial.bytes}-${bytes - 1}/${bytes}`) {
      throw new MirrorFault('response')
    }
    offset = partial.bytes
  }
  const length = headers['content-length']
  if (length !== undefined && (!/^[0-9]+$/u.test(length) || Number(length) !== bytes - offset)) {
    throw new MirrorFault('response')
  }
  return offset
}

async function openTransfer(
  source: Source,
  item: Resource,
  partial: ResumablePart | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Transfer> {
  const started = performance.now()
  let url = sourceUrl(source.url)
  const allowed = new Set([url.hostname, ...source.redirects])
  for (let redirects = 0; ; redirects += 1) {
    const range = partial?.url === url.href ? partial : undefined
    const headers: OutgoingHttpHeaders = { 'Accept-Encoding': 'identity', 'User-Agent': 'DSH-Community-Desktop' }
    if (range) {
      headers.Range = `bytes=${range.bytes}-`
      headers['If-Range'] = range.etag
    }
    const connection = await connect(url, headers, signal, timeoutMs)
    const { response } = connection
    try {
      const { statusCode, headers: { location } } = response
      if (statusCode === 301 || statusCode === 302 || statusCode === 303 || statusCode === 307 || statusCode === 308) {
        if (!location || redirects >= 3) throw new MirrorFault('redirect')
        const next = sourceUrl(location, url)
        if (!allowed.has(next.hostname) || (item.contentTypes && next.port)) throw new MirrorFault('redirect')
        await connection.close()
        url = next
        continue
      }
      const offset = transferOffset(response, range, item)
      const etag = strongEtag(response)
      return { ...connection, url, started, offset, etag }
    } catch (error) {
      await connection.close()
      throw error
    }
  }
}

async function verify(path: string, item: Resource, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const stats = await lstat(path).catch((error: unknown) => {
    if (nodeCode(error) === 'ENOENT') return undefined
    throw reportLocalFailure('MANAGED_DOWNLOAD_DISK', 'Could not inspect the managed tool download cache.', error)
  })
  if (!stats?.isFile() || stats.size !== item.bytes) return false
  const file = await disk(() => open(path, constants.O_RDONLY | constants.O_NOFOLLOW))
  try { return await verifyBytes(file, item, signal) }
  finally { await disk(() => file.close()) }
}

async function verifyBytes(file: FileHandle, item: Resource, signal: AbortSignal): Promise<boolean> {
  const hash = 'gitBlob' in item ? createHash('sha1').update('blob ' + String(item.bytes) + '\0') : createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let position = 0
  while (position < item.bytes) {
    signal.throwIfAborted()
    const { bytesRead } = await disk(() => file.read(buffer, 0, Math.min(buffer.length, item.bytes - position), position))
    if (bytesRead === 0) return false
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  const { bytesRead } = await disk(() => file.read(buffer, 0, 1, position))
  signal.throwIfAborted()
  return bytesRead === 0 && hash.digest('hex') === ('gitBlob' in item ? item.gitBlob : item.sha256)
}

async function writeChunk(file: FileHandle, chunk: Buffer, offset: number): Promise<void> {
  let position = 0
  while (position < chunk.length) {
    const filePosition = offset + position
    const { bytesWritten } = await disk(() => file.write(chunk, position, chunk.length - position, filePosition))
    if (!bytesWritten) throw new HarnessError('Could not write to the managed tool download cache.', 'MANAGED_DOWNLOAD_DISK')
    position += bytesWritten
  }
}

/** Keep the sample in the paused response so the selected request continues from byte zero. */
async function sampleBody(transfer: Transfer, size: number, windowMs: number, signal: AbortSignal): Promise<number> {
  const { response } = transfer
  const ready = Promise.withResolvers<number>()
  const closed = () => { ready.reject(new MirrorFault('network', true)) }
  const inspect = () => {
    if (response.readableLength >= size) {
      ready.resolve(size)
      return
    }
    // A sized read raises the stream's buffer limit. Only a truncated response can return fewer bytes at EOF.
    if (response.read(size) !== null || response.destroyed || response.readableEnded) closed()
  }
  const timer = setTimeout(() => {
    if (response.readableLength) ready.resolve(response.readableLength)
    else ready.reject(new MirrorFault('idle-timeout', true))
  }, windowMs)
  response.on('readable', inspect)
  response.once('end', closed)
  response.once('close', closed)
  try {
    inspect()
    return await ready.promise
  } catch (error) {
    await transfer.close()
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    response.off('readable', inspect)
    response.off('end', closed)
    response.off('close', closed)
  }
}

async function transferBody(
  transfer: Transfer,
  part: FileHandle,
  item: Resource,
  signal: AbortSignal,
  config: DownloadConfig,
  alternatives: ReadonlyMap<SourceChoice, Sample>,
  notify: (progress: Progress) => void,
): Promise<{ fault: MirrorFault; partial?: ResumablePart } | undefined> {
  const { response, offset, etag, url } = transfer
  let bytes = offset
  if (offset === 0) await disk(() => part.truncate(0))
  const idle = new MirrorFault('idle-timeout', true)
  const timer = setTimeout(() => response.destroy(idle), config.idleTimeoutMs)
  let previous = bytes
  let started = performance.now()
  const checkSpeed = () => {
    const now = performance.now()
    const received = bytes - previous
    const elapsed = now - started
    previous = bytes
    started = now
    const remaining = item.bytes - bytes
    if (received >= config.probeBytes || remaining <= config.probeBytes) return
    // Switching costs a full restart. A different mirror cannot reuse this response's validator.
    const best = fastestSample(alternatives)
    if (best && best.bytesPerMs * remaining > (received / elapsed) * item.bytes) {
      response.destroy(new MirrorFault('slow', true))
    }
  }
  const monitor = item.bytes > config.probeBytes ? setInterval(checkSpeed, config.slowWindowMs) : undefined
  try {
    notify({ phase: 'fetch', host: url.hostname, bytes, total: item.bytes })
    for await (const chunk of response as AsyncIterable<Buffer>) {
      signal.throwIfAborted()
      if (chunk.length > item.bytes - bytes) throw new MirrorFault('response')
      await writeChunk(part, chunk, bytes)
      bytes += chunk.length
      timer.refresh()
      notify({ phase: 'fetch', host: url.hostname, bytes, total: item.bytes })
    }
    signal.throwIfAborted()
    if (bytes === item.bytes) return undefined
    throw new MirrorFault('network', true)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof HarnessError && !(error instanceof MirrorFault)) throw error
    const fault = error instanceof MirrorFault ? error : new MirrorFault('network', true)
    if (fault.retryable && fault.kind !== 'slow' && etag && bytes > 0 && bytes < item.bytes) {
      return { fault, partial: { bytes, etag, url: url.href } }
    }
    return { fault }
  } finally {
    clearTimeout(timer)
    clearInterval(monitor)
  }
}

function sourceKey(item: DiagnosticResource, raw: string): string {
  const scope = item.scope ? [item.scope.target, item.scope.tool, item.scope.resource, URL.parse(raw)?.origin ?? raw] : [item.key, raw]
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

function orderSources(item: Resource, health: MirrorHealth): SourceChoice[] {
  const sources = new Map<string, SourceChoice>()
  for (const source of item.sources) {
    if (sources.has(source.url)) continue
    sources.set(source.url, { healthKey: sourceKey(item, source.url), source })
  }
  const choices = [...sources.values()]
  const fallback = item.orderedSources ? choices.pop() : undefined
  const ranked = health.rank(choices)
  if (fallback) ranked.push(fallback)
  return ranked
}

interface FetchOptions {
  readonly item: Resource
  readonly part: FileHandle
  readonly resume?: { checkpoint: Checkpoint | undefined }
  readonly complete: () => Promise<boolean>
  readonly signal: AbortSignal
  readonly deadline: number
  readonly notify: (progress: Progress) => void
}

async function downloadFromMirrors(
  options: FetchOptions,
  config: DownloadConfig,
  health: MirrorHealth,
): Promise<void> {
  const { item, part, complete, signal, deadline, notify } = options
  const sources = orderSources(item, health)
  const saved = options.resume?.checkpoint
  const resumable = sources.findIndex(({ source }) => source.url === saved?.source)
  if (resumable > 0) sources.unshift(...sources.splice(resumable, 1))
  const ended = new AbortController()
  const requestSignal = AbortSignal.any([signal, ended.signal])
  const alternatives = new Map<SourceChoice, Sample>()

  const probe = async (choice: SourceChoice, partial?: ResumablePart, sample = false): Promise<Probe> => {
    const started = performance.now()
    try {
      const transfer = await openTransfer(choice.source, item, partial, requestSignal, config.connectTimeoutMs)
      // Get the validator from the current origin. Never send a header read from disk.
      if (!partial && saved && options.resume.checkpoint === saved && choice.source.url === saved.source
        && transfer.etag && validator(transfer.url.href, transfer.etag).equals(saved.validator)) {
        const range = { bytes: saved.bytes, etag: transfer.etag, url: transfer.url.href }
        await transfer.close()
        options.resume.checkpoint = undefined
        try {
          return { transfer: await openTransfer(choice.source, item, range, requestSignal, config.connectTimeoutMs) }
        } catch (cause) {
          if (!(cause instanceof MirrorFault) || cause.kind !== 'response') throw cause
          return { transfer: await openTransfer(choice.source, item, undefined, requestSignal, config.connectTimeoutMs) }
        }
      }
      if (sample) {
        const windowMs = Math.min(config.slowWindowMs, config.idleTimeoutMs)
        const bytes = await sampleBody(transfer, Math.min(config.probeBytes, item.bytes), windowMs, requestSignal)
        const bytesPerMs = bytes / Math.max(1, performance.now() - started)
        alternatives.set(choice, { response: transfer.response, bytesPerMs })
      }
      return { transfer }
    } catch (error) {
      if (!(error instanceof MirrorFault)) throw error
      if (!requestSignal.aborted) health.record(choice.healthKey, error.kind, performance.now() - started)
      return { fault: error }
    }
  }

  const attempt = async (choice: SourceChoice, candidate: Probe): Promise<{ fault: MirrorFault; partial?: ResumablePart } | undefined> => {
    if ('fault' in candidate) return candidate
    const transfer = candidate.transfer
    try {
      const resume = options.resume
      const tag = resume && transfer.etag ? validator(transfer.url.href, transfer.etag) : undefined
      if (resume) resume.checkpoint = undefined
      const result = await transferBody(transfer, part, item, requestSignal, config, alternatives, (progress) => {
        if (resume && tag) {
          resume.checkpoint = progress.bytes > 0 && progress.bytes < item.bytes
            ? { source: choice.source.url, bytes: progress.bytes, validator: tag } : undefined
        }
        notify(progress)
      })
      signal.throwIfAborted()
      if (result) {
        health.record(choice.healthKey, result.fault.kind, performance.now() - transfer.started)
        return result
      }
      notify({ phase: 'verify', host: transfer.url.hostname, bytes: item.bytes, total: item.bytes })
      if (!await complete()) {
        health.record(choice.healthKey, 'integrity', performance.now() - transfer.started)
        return { fault: new MirrorFault('integrity', transfer.offset > 0) }
      }
      health.record(choice.healthKey, 'success', performance.now() - transfer.started, item.bytes - transfer.offset)
      return undefined
    } finally {
      await transfer.close()
    }
  }

  const deferred: { choice: SourceChoice; retryAt: number }[] = []
  const retry = async (choice: SourceChoice, result: { fault: MirrorFault; partial?: ResumablePart }): Promise<boolean> => {
    const { retryable, retryAt } = result.fault
    if (!retryable || retryAt >= deadline) return false
    if (retryAt > performance.now()) {
      deferred.push({ choice, retryAt })
      return false
    }
    signal.throwIfAborted()
    return !await attempt(choice, await probe(choice, result.partial))
  }

  const mirrors = item.orderedSources ? Math.max(1, sources.length - 1) : sources.length
  const limit = item.bytes > config.probeBytes ? config.probeConcurrency : Math.min(config.probeConcurrency, 2)
  const concurrency = saved ? 1 : Math.min(limit, mirrors)
  const pending = new Map<SourceChoice, Promise<{ choice: SourceChoice; candidate: Probe }>>()
  for (const choice of sources.slice(0, concurrency)) {
    const promise = probe(choice, undefined, concurrency > 1).then(candidate => ({ choice, candidate }))
    // A losing probe can be cancelled before it is selected.
    void promise.catch(() => undefined)
    pending.set(choice, promise)
  }
  const initial = [...pending.values()]
  const retries: { choice: SourceChoice; result: { fault: MirrorFault; partial?: ResumablePart } }[] = []
  try {
    while (pending.size) {
      signal.throwIfAborted()
      const best = fastestSample(alternatives)
      const next = best && pending.get(best.choice)
      const { choice, candidate } = await (next ?? Promise.race(pending.values()))
      pending.delete(choice)
      alternatives.delete(choice)
      const result = await attempt(choice, candidate)
      if (!result) return
      if (result.partial) {
        // The partial belongs to this transfer and is valid only until another body starts.
        if (await retry(choice, result)) return
      } else {
        retries.push({ choice, result })
      }
    }
    for (const { choice, result } of retries) {
      if (await retry(choice, result)) return
    }
    for (const choice of sources.slice(concurrency)) {
      signal.throwIfAborted()
      const result = await attempt(choice, await probe(choice))
      if (!result || await retry(choice, result)) return
    }
    deferred.sort((left, right) => left.retryAt - right.retryAt)
    for (const { choice, retryAt } of deferred) {
      const wait = Math.ceil(retryAt - performance.now())
      if (wait > 0) await delay(wait, undefined, { signal })
      signal.throwIfAborted()
      if (!await attempt(choice, await probe(choice))) return
    }
    signal.throwIfAborted()
    throw new HarnessError('No mirror returned the verified tool file. Check the connection and try again.', 'MANAGED_DOWNLOAD_UNAVAILABLE')
  } finally {
    ended.abort()
    const settled = await Promise.allSettled(initial)
    await Promise.all(settled.flatMap((entry) => {
      if (entry.status === 'fulfilled' && 'transfer' in entry.value.candidate) return [entry.value.candidate.transfer.close()]
      return []
    }))
  }
}

const requireKoffi = createLazyRequire<typeof import('koffi')['default']>('koffi', import.meta.url)

function wheelCacheChanged(cause?: unknown): HarnessError {
  return new HarnessError('The managed wheel cache path is occupied or changed during download.', 'MANAGED_DOWNLOAD_CACHE_CHANGED', { cause })
}

function noReparsePoint(path: string): boolean {
  if (process.platform !== 'win32') return true
  const kernel32 = requireKoffi().load('kernel32.dll')
  const getAttributes = kernel32.func('__stdcall', 'GetFileAttributesW', 'uint32_t', ['str16']) as (path: string) => number
  const attributes = getAttributes(win32.toNamespacedPath(path))
  const invalidFileAttributes = 0xffffffff
  const reparsePoint = 0x400
  return attributes !== invalidFileAttributes && !(attributes & reparsePoint)
}

interface CacheDirectory {
  readonly path: string
  readonly stat: BigIntStats
}

function wheelCacheDirectory(path: string, canonical = true): CacheDirectory | undefined {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) return undefined
    if (!stat.isDirectory() || !noReparsePoint(path)) throw wheelCacheChanged()
    const actual = realpathSync.native(path)
    if ((canonical && actual !== path) || !sameDirectory(stat, lstatSync(actual, { bigint: true }))) throw wheelCacheChanged()
    return { path: actual, stat }
  } catch (cause) {
    if (cause instanceof HarnessError) throw cause
    throw wheelCacheChanged(cause)
  }
}

function requireCacheDirectory(directory: CacheDirectory): void {
  if (!sameDirectory(directory.stat, wheelCacheDirectory(directory.path)?.stat)) throw wheelCacheChanged()
}

async function removeEmptyCacheDirectory(directory: CacheDirectory): Promise<void> {
  try {
    if (sameDirectory(directory.stat, wheelCacheDirectory(directory.path)?.stat)) await rmdir(directory.path)
  } catch (cause) {
    // A nonempty or changed private directory may contain another process's files.
    if (!(cause instanceof HarnessError) && !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(nodeCode(cause) ?? '')) throw cause
  }
}

function discardWheel(directories: readonly CacheDirectory[], path: string, owned: BigIntStats): void {
  try {
    for (const entry of directories) {
      if (!sameDirectory(entry.stat, wheelCacheDirectory(entry.path)?.stat)) return
    }
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (file?.nlink === 1n && noReparsePoint(path) && sameFile(owned, file)) unlinkSync(path)
  } catch (cause) {
    // Another process may have removed or replaced the private stage.
    if (!(cause instanceof HarnessError) && nodeCode(cause) !== 'ENOENT') {
      throw reportLocalFailure('MANAGED_DOWNLOAD_DISK', 'Could not remove the staged wheel.', cause)
    }
  }
}

async function fetchWheel(
  root: string, identity: string, filename: string, refresh: boolean,
  options: Omit<FetchOptions, 'part' | 'complete' | 'item'> & { item: Download }, config: DownloadConfig, health: MirrorHealth,
): Promise<string> {
  const { item, signal } = options
  const initial = wheelCacheDirectory(root, false)
  if (!initial) await disk(() => mkdir(root, { recursive: true, mode: 0o700 }))
  const parent = initial ?? wheelCacheDirectory(root, false)
  if (!parent) throw wheelCacheChanged()
  const destination = join(parent.path, identity)
  const cached = join(destination, filename)
  const checkHit = async (): Promise<boolean> => {
    requireCacheDirectory(parent)
    const directory = wheelCacheDirectory(destination)
    if (!directory) return false
    if (!noReparsePoint(cached)) throw wheelCacheChanged()
    const verified = await readPinned(cached, item, signal).catch((cause: unknown) => {
      signal.throwIfAborted()
      throw wheelCacheChanged(cause)
    })
    requireCacheDirectory(parent)
    requireCacheDirectory(directory)
    const stat = lstatSync(cached, { bigint: true, throwIfNoEntry: false })
    if (!verified || !stat || !noReparsePoint(cached) || !sameFile(verified, stat)) throw wheelCacheChanged()
    return true
  }
  if (await checkHit() && !refresh) return cached
  signal.throwIfAborted()
  requireCacheDirectory(parent)
  const temporary = await disk(() => mkdtemp(join(parent.path, '.wheel-')))
  requireCacheDirectory(parent)
  const stage = wheelCacheDirectory(temporary)
  if (!stage) throw wheelCacheChanged()
  const candidate = join(temporary, 'artifact')
  await disk(() => mkdir(candidate, { mode: 0o700 }))
  requireCacheDirectory(stage)
  const source = wheelCacheDirectory(candidate)
  if (!source) throw wheelCacheChanged()
  const path = join(source.path, filename)
  const file = await disk(() => open(path, 'wx+', 0o600))
  let staged: BigIntStats | undefined
  try {
    await downloadFromMirrors({
      ...options, part: file,
      async complete() {
        const verified = await disk(() => file.stat({ bigint: true }))
        if (!await verifyBytes(file, item, signal) || !sameFile(verified, await disk(() => file.stat({ bigint: true })))) return false
        staged = verified
        await disk(() => file.close())
        signal.throwIfAborted()
        if (!await checkHit()) {
          requireCacheDirectory(parent)
          requireCacheDirectory(stage)
          requireCacheDirectory(source)
          const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
          if (!stat || !noReparsePoint(path) || !sameFile(verified, stat)) throw wheelCacheChanged()
          const published = publishDirectory(stage, source, parent, destination)
          if (!await checkHit()) throw wheelCacheChanged()
          if (published) requireCacheDirectory({ path: destination, stat: source.stat })
        }
        return true
      },
    }, config, health)
    return cached
  } finally {
    try {
      staged ??= await disk(() => file.stat({ bigint: true }))
    } finally {
      await disk(() => file.close())
    }
    discardWheel([parent, stage, source], path, staged)
    await removeEmptyCacheDirectory(source)
    await removeEmptyCacheDirectory(stage)
  }
}

/**
 * Create the managed downloader for a Host-owned cache.
 * @param root - Absolute cache directory outside user workspaces.
 * @param config - Validated download settings from downloadConfig.
 * @returns Transport that owns recent observations and scoped transfer state.
 */
export function createTransport(root: string, config: DownloadConfig): ManagedTransport {
  if (!isAbsolute(root)) throw new HarnessError('The managed download cache requires an absolute path.', 'MANAGED_DOWNLOAD_CONFIG')
  const settings = { ...config }
  const health = new MirrorHealth(settings.healthWindowMs)

  return {
    diagnostics(item) {
      return item.sources.flatMap((source): SourceDiagnostic[] => {
        const url = URL.parse(source.url)
        if (!url) return []
        const recent = health.latest(sourceKey(item, source.url))
        const category = recent?.result ?? 'no-observation'
        let verification: SourceDiagnostic['verification'] = 'not-checked'
        if (category === 'success') verification = 'verified'
        if (category === 'integrity') verification = 'mismatch'
        return [{ category, host: url.hostname, elapsedMs: recent ? Math.round(recent.elapsed) : null, verification }]
      })
    },
    async fetchVerified(item, signal, notify, options) {
      signal.throwIfAborted()
      if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > settings.maxAssetBytes
        || !item.sources.length || ('gitBlob' in item ? !/^[a-f0-9]{40}$/u.test(item.gitBlob) : !/^[a-f0-9]{64}$/u.test(item.sha256))
        || (item.wheelFilename !== undefined && !/^[a-z0-9_][a-z0-9_.+!-]{0,249}\.whl$/iu.test(item.wheelFilename))) {
        throw new HarnessError('The pinned download does not meet managed tool limits.', 'MANAGED_DOWNLOAD_ASSET')
      }
      const timeout = new AbortController()
      const operationSignal = AbortSignal.any([signal, timeout.signal])
      const deadline = performance.now() + settings.totalTimeoutMs
      const timer = setTimeout(() => {
        timeout.abort(new HarnessError(
          'The managed tool download exceeded its time limit. Check the connection and try again.',
          'MANAGED_DOWNLOAD_TIMEOUT',
        ))
      }, settings.totalTimeoutMs)
      const digest = 'gitBlob' in item ? 'blob-' + item.gitBlob : item.sha256
      const identity = digest + '-' + String(item.bytes)
      const cached = join(root, identity + '.archive')
      let part: string | undefined
      const report = (progress: Progress) => {
        try {
          notify(progress)
        } catch (cause) {
          throw reportLocalFailure('MANAGED_DOWNLOAD_PROGRESS', 'Could not report managed tool download progress.', cause)
        }
      }
      try {
        const transfer = { item, signal: operationSignal, deadline, notify: report }
        if (item.wheelFilename !== undefined) {
          return await fetchWheel(root, identity, item.wheelFilename, options?.refresh === true, { ...transfer, item }, settings, health)
        }
        if (!options?.refresh && await verify(cached, item, operationSignal)) return cached
        operationSignal.throwIfAborted()
        await disk(() => mkdir(root, { recursive: true, mode: 0o700 }))
        operationSignal.throwIfAborted()
        const staged = join(root, `${randomUUID()}.part`)
        const saved = item.resume ? join(root, identity + '.resume') : undefined
        const { file, checkpoint } = await disk(() => openStage(staged, saved, item.bytes, item.sources.map(source => source.url)))
        part = staged
        const resume = { checkpoint }
        try {
          await downloadFromMirrors({
            ...transfer, part: file, ...(saved ? { resume } : {}),
            async complete() {
              const stat = await disk(() => file.stat({ bigint: true }))
              if (!await verifyBytes(file, item, operationSignal)) return false
              if (!sameFile(stat, await disk(() => lstat(staged, { bigint: true })))) throw wheelCacheChanged()
              operationSignal.throwIfAborted()
              await disk(() => file.close())
              try {
                await rename(staged, cached)
                part = undefined
              } catch (cause) {
                // Windows may deny replacement while a concurrent reader holds the winning archive open.
                if (process.platform !== 'win32' || nodeCode(cause) !== 'EPERM' || !await verify(cached, item, operationSignal)) {
                  throw reportLocalFailure('MANAGED_DOWNLOAD_DISK', 'Could not access the managed tool download cache.', cause)
                }
              }
              return true
            },
          }, settings, health)
        } finally {
          const prefix = resume.checkpoint
          let keep = false
          try {
            if (saved && prefix) keep = await disk(() => sealStage(file, prefix))
          } finally {
            await disk(() => file.close())
          }
          if (keep && saved) {
            await disk(() => rename(staged, saved))
            part = undefined
          }
        }
        return cached
      } finally {
        clearTimeout(timer)
        if (part) {
          const staged = part
          await disk(() => rm(staged, { force: true }))
        }
      }
    },
  }
}
