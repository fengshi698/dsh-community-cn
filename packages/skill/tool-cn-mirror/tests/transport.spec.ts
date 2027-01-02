import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import type { IncomingHttpHeaders } from 'node:http'
import type { RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createTransport, downloadConfig } from '../src/transport.ts'
import type { Download, DownloadConfig } from '../src/transport.ts'
import type { Source } from '../src/types.ts'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('node:https', () => ({ default: { get } }))

const originalBytes = Buffer.from('synthetic mirror archive')
const split = 10
const etag = '"immutable-v1"'
const a: Source = { url: 'https://a.test/tool.whl', redirects: [] }
const b: Source = { url: 'https://b.test/tool.whl', redirects: [] }

class Response extends PassThrough {
  readonly headersDistinct: Record<string, string[]>

  constructor(readonly statusCode: number, readonly headers: IncomingHttpHeaders) {
    super()
    this.headersDistinct = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [String(value)]]))
  }
}

interface Request {
  url: URL
  options: RequestOptions
  respond: (status: number, headers?: IncomingHttpHeaders) => Response
  disconnect: (code: string) => void
}

let root: string
let requests: Request[]
let active: Set<EventEmitter>

function serve(handle: (request: Request, index: number) => void): void {
  get.mockImplementation((url: URL, options: RequestOptions, callback: (response: Response) => void) => {
    const socket = new EventEmitter()
    active.add(socket)
    let response: Response | undefined
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      active.delete(socket)
      options.signal?.removeEventListener('abort', close)
      response?.destroy()
      queueMicrotask(() => socket.emit('close'))
    }

    const entry: Request = {
      url,
      options,
      respond(status, headers = {}) {
        response = new Response(status, headers)
        if (!closed) callback(response)
        response.once('close', close)
        return response
      },
      disconnect(code) {
        if (closed) return
        const error = Object.assign(new Error(code), { code })
        if (response) response.destroy(error)
        else socket.emit('error', error)
        close()
      },
    }
    requests.push(entry)
    options.signal?.addEventListener('abort', close, { once: true })
    queueMicrotask(() => { handle(entry, requests.indexOf(entry)) })
    return Object.assign(socket, { destroy: close })
  })
}

function download(sources = [a], bytes = originalBytes): Download {
  return { key: 'ffmpeg-v1', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), sources }
}

function transport(overrides: Partial<DownloadConfig> = {}) {
  return createTransport(root, downloadConfig({
    connectTimeoutMs: 80,
    idleTimeoutMs: 400,
    totalTimeoutMs: 1_000,
    ...overrides,
  }))
}

const ignoreProgress = () => undefined

function finish(request: Request, bytes = originalBytes): void {
  request.respond(200, { 'content-length': String(bytes.length), etag }).end(bytes)
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-mirror-test-')))
  requests = []
  active = new Set()
})

afterEach(async () => {
  try {
    expect(active.size).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe('mirror transport', () => {
  it.runIf(process.platform === 'darwin' || process.platform === 'win32')('reuses a verified wheel under its exact filename in the cache', async () => {
    serve((request) => { finish(request) })
    const archive = { ...download(), wheelFilename: 'example-1.0-py3-none-any.whl' }
    const source = transport()
    const signal = new AbortController().signal
    const path = await source.fetchVerified(archive, signal, ignoreProgress)
    expect(path).toBe(join(root, `${archive.sha256}-${archive.bytes}`, archive.wheelFilename))
    expect(await readFile(path)).toEqual(originalBytes)
    expect(await source.fetchVerified(archive, signal, ignoreProgress)).toBe(path)
    await expect(source.fetchVerified({ ...archive, wheelFilename: '../untrusted.whl' }, signal, ignoreProgress))
      .rejects.toMatchObject({ code: 'MANAGED_DOWNLOAD_ASSET' })
    expect(requests).toHaveLength(1)
  })

  it.each(['cancelled', 'invalid'])('cleans up an owned %s wheel download', async (kind) => {
    const archive = { ...download(), wheelFilename: 'example-1.0-py3-none-any.whl' }
    const controller = new AbortController()
    serve((request) => {
      if (kind === 'cancelled') request.respond(200, { etag }).write(originalBytes.subarray(0, split))
      else finish(request, Buffer.alloc(originalBytes.length))
    })
    const result = transport().fetchVerified(archive, controller.signal, (progress) => {
      if (progress.bytes === split) controller.abort()
    })
    await expect(result).rejects.toThrow()
    expect(await readdir(root)).toEqual([])
  })

  it('leaves another writer’s replacement in a private wheel stage intact', async () => {
    const archive = { ...download(), wheelFilename: 'example-1.0-py3-none-any.whl' }
    let replacement = ''
    serve((request) => { finish(request) })
    const result = transport().fetchVerified(archive, new AbortController().signal, (progress) => {
      if (progress.phase !== 'verify') return
      replacement = join(root, readdirSync(root)[0]!, 'artifact', archive.wheelFilename)
      renameSync(replacement, replacement + '.moved')
      writeFileSync(replacement, 'concurrent save')
    })
    await expect(result).rejects.toMatchObject({ code: 'MANAGED_DOWNLOAD_CACHE_CHANGED' })
    expect(await readFile(replacement, 'utf8')).toBe('concurrent save')
    expect(await readFile(replacement + '.moved')).toEqual(originalBytes)
  })

  it.runIf(process.platform === 'darwin' || process.platform === 'win32')('cleans up a wheel stage after losing publication', async () => {
    const archive = { ...download(), wheelFilename: 'example-1.0-py3-none-any.whl' }
    const first = Promise.withResolvers<Request>()
    serve((request, index) => {
      if (index === 0) first.resolve(request)
      else finish(request)
    })
    const signal = new AbortController().signal
    const slow = transport({ connectTimeoutMs: 2_000, totalTimeoutMs: 3_000 }).fetchVerified(archive, signal, ignoreProgress)
    const pending = await first.promise
    const winner = await transport().fetchVerified(archive, signal, ignoreProgress)
    finish(pending)
    expect(await slow).toBe(winner)
    expect(await readFile(winner)).toEqual(originalBytes)
    expect(await readdir(root)).toEqual([archive.sha256 + '-' + String(archive.bytes)])
  })

  it.each(['cached bytes', 'unrelated file', 'replacement during fetch'])('keeps %s outside an aliased wheel cache directory intact', async (kind) => {
    const archive = { ...download(), wheelFilename: 'example-1.0-py3-none-any.whl' }
    const cache = join(root, `${archive.sha256}-${archive.bytes}`)
    const outside = await mkdtemp(join(tmpdir(), 'dsh-outside-cache-'))
    onTestFinished(() => rm(outside, { recursive: true, force: true }))
    const destination = join(outside, archive.wheelFilename)
    const before = kind === 'cached bytes' ? originalBytes : Buffer.from('user data that must be preserved')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await writeFile(destination, before)
    if (kind !== 'replacement during fetch') await symlink(outside, cache, linkType)
    serve((request) => {
      if (kind === 'replacement during fetch') {
        if (existsSync(cache)) renameSync(cache, cache + '.old')
        symlinkSync(outside, cache, linkType)
      }
      finish(request)
    })
    const outcome = await transport().fetchVerified(archive, new AbortController().signal, ignoreProgress).catch((cause: unknown) => cause)
    expect(await readFile(destination)).toEqual(before)
    expect(outcome).toMatchObject({ code: 'MANAGED_DOWNLOAD_CACHE_CHANGED' })
    expect(requests).toHaveLength(kind === 'replacement during fetch' ? 1 : 0)
  })

  it.each([true, false])('contacts the ordered fallback only after a failed mirror (valid mirror: %s)', async (valid) => {
    serve((request) => { finish(request, valid || request.url.href === b.url ? originalBytes : Buffer.alloc(originalBytes.length)) })
    const item = { ...download([a, b]), orderedSources: true }
    const path = await transport().fetchVerified(item, new AbortController().signal, ignoreProgress)
    expect(await readFile(path)).toEqual(originalBytes)
    expect(requests.map(request => request.url.href)).toEqual(valid ? [a.url] : [a.url, b.url])
  })

  it('tries real file URLs and reuses a reachable response while the first host stalls', async () => {
    serve((request) => {
      if (request.url.hostname === 'b.test') finish(request)
    })
    const path = await transport().fetchVerified(download([a, b]), new AbortController().signal, ignoreProgress)
    expect(await readFile(path)).toEqual(originalBytes)
    expect(requests.map(request => request.url.href)).toEqual([a.url, b.url])
    expect(await readdir(root)).toEqual([basename(path)])
  })

  it('races actual bytes across the catalog mirrors and reuses the winning response', async () => {
    const mirrors = [a, b, ...['c', 'd', 'e'].map(host => ({ url: `https://${host}.test/tool.whl`, redirects: [] }))]
    const official = { url: 'https://origin.test/tool.whl', redirects: [] }
    const bytes = Buffer.alloc(512 * 1024, 17)
    const item = { ...download([...mirrors, official], bytes), orderedSources: true, resume: true }
    const hosts = new Set<string>()
    serve((request) => {
      if (request.url.hostname === 'e.test') {
        finish(request, bytes)
      } else {
        request.respond(200, { etag }).write(Buffer.from('trickle'))
      }
    })
    const path = await transport().fetchVerified(item, new AbortController().signal, ({ host }) => { hosts.add(host) })
    expect(hosts).toEqual(new Set(['e.test']))
    expect((await readFile(path)).equals(bytes)).toBe(true)
    expect(requests.map(request => request.url.href)).toEqual(mirrors.map(source => source.url))
  })

  it('replaces a fast initial burst followed by a slow drip with a faster download', async () => {
    const bytes = Buffer.alloc(1024, 17)
    const item = { ...download([a, b], bytes), resume: true }
    const client = transport({ probeBytes: 64, slowWindowMs: 50 })
    const hosts: string[] = []
    serve((request) => {
      if (request.url.hostname !== 'a.test') return
      const response = request.respond(200, { etag })
      response.write(Buffer.alloc(64, 33))
      const timer = setInterval(() => response.write('x'), 10)
      response.once('close', () => { clearInterval(timer) })
    })
    const path = await client.fetchVerified(item, new AbortController().signal, (progress) => {
      if (progress.phase !== 'fetch') return
      if (hosts.at(-1) !== progress.host) hosts.push(progress.host)
      if (progress.host === 'a.test' && progress.bytes === 64) finish(requests[1]!, bytes)
    })
    expect(hosts).toEqual(['a.test', 'b.test'])
    expect(requests).toHaveLength(2)
    expect(requests[1]?.options.headers).not.toHaveProperty('Range')
    expect((await readFile(path)).equals(bytes)).toBe(true)
    expect(await readdir(root)).toEqual([basename(path)])
  })

  it('switches to the fastest live sample even when it came last in the catalog', async () => {
    const bytes = Buffer.alloc(2048, 17)
    const c = { url: 'https://c.test/tool.whl', redirects: [] }
    const client = transport({ probeBytes: 64, slowWindowMs: 80, connectTimeoutMs: 500 })
    const item = download([a, b, c], bytes)
    const hosts = new Set<string>()
    serve((request) => {
      if (request.url.href === a.url) request.respond(200).write(bytes.subarray(0, 64))
    })
    await client.fetchVerified(item, new AbortController().signal, ({ host, bytes: received }) => {
      hosts.add(host)
      if (host !== 'a.test' || received !== 64) return
      finish(requests[2]!, bytes)
      const timer = setTimeout(() => { finish(requests[1]!, bytes) }, 15)
      onTestFinished(() => { clearTimeout(timer) })
    })
    expect([...hosts]).toEqual(['a.test', 'c.test'])
    expect(client.diagnostics(item).map(row => row.category)).toEqual(['slow', 'no-observation', 'success'])
  })

  it('keeps a viable slow transfer when the sampled peer has disconnected', async () => {
    const bytes = Buffer.alloc(1024, 17)
    const client = transport({ probeBytes: 64, slowWindowMs: 40 })
    const item = download([a, b], bytes)
    serve((request) => {
      if (request.url.href === b.url) {
        const peer = request.respond(200)
        peer.write(bytes.subarray(0, 64))
        const disconnect = setTimeout(() => { request.disconnect('ECONNRESET') }, 10)
        peer.once('close', () => { clearTimeout(disconnect) })
        return
      }
      const response = request.respond(200)
      response.write(bytes.subarray(0, 64))
      const finishTransfer = setTimeout(() => response.end(bytes.subarray(64)), 140)
      response.once('close', () => { clearTimeout(finishTransfer) })
    })
    const path = await client.fetchVerified(item, new AbortController().signal, ignoreProgress)
    expect((await readFile(path)).equals(bytes)).toBe(true)
    expect(requests).toHaveLength(2)
  })

  it('continues a partial sample when no mirror supplies a full sample within the window', async () => {
    const client = transport({ probeBytes: 16, slowWindowMs: 25 })
    let stream: Response | undefined
    serve((request) => {
      if (request.url.href === a.url) {
        stream = request.respond(200)
        stream.write(originalBytes.subarray(0, split))
      } else request.respond(404).end()
    })
    const result = await client.fetchVerified(download([a, b]), new AbortController().signal, ({ bytes }) => {
      if (bytes === split) stream?.end(originalBytes.subarray(split))
    })
    expect(await readFile(result)).toEqual(originalBytes)
    expect(requests).toHaveLength(2)
  })

  it('discards a fast corrupt body and verifies the next mirror before contacting the official source', async () => {
    const official = { url: 'https://origin.test/tool.whl', redirects: [] }
    const item = { ...download([a, b, official]), orderedSources: true }
    const client = transport({ probeBytes: 8, connectTimeoutMs: 500 })
    serve((request) => {
      if (request.url.href === a.url) finish(request, Buffer.alloc(item.bytes))
    })
    const result = await client.fetchVerified(item, new AbortController().signal, ({ host, phase }) => {
      if (host === 'a.test' && phase === 'verify') finish(requests[1]!)
    })
    expect(await readFile(result)).toEqual(originalBytes)
    expect(client.diagnostics(item).map(row => row.verification)).toEqual(['mismatch', 'verified', 'not-checked'])
    expect(requests).toHaveLength(2)
  })

  it('cancels all paused responses without publishing a partial sample', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<Response>()
    serve((request) => {
      const response = request.respond(200, { etag })
      response.write(originalBytes.subarray(0, split))
      if (request.url.href === b.url) started.resolve(response)
    })
    const item = { ...download([a, b]), resume: true }
    const result = transport().fetchVerified(item, controller.signal, ignoreProgress)
    const paused = await started.promise
    expect(paused.readableLength).toBe(split)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(paused.destroyed).toBe(true)
    expect(await readdir(root)).toEqual([])
  })

  it('separates integrity failures from successful verification in diagnostics without new requests', async () => {
    serve((request) => {
      finish(request, request.url.hostname === 'a.test' ? Buffer.alloc(originalBytes.length) : originalBytes)
    })
    const downloader = transport({ probeConcurrency: 1 })
    const item = download([a, b])
    expect(downloader.diagnostics(item).map(row => row.verification)).toEqual(['not-checked', 'not-checked'])
    expect(requests).toHaveLength(0)
    await downloader.fetchVerified(item, new AbortController().signal, ignoreProgress)
    const diagnostics = downloader.diagnostics(item)
    expect(diagnostics).toMatchObject([
      { category: 'integrity', host: 'a.test', verification: 'mismatch' },
      { category: 'success', host: 'b.test', verification: 'verified' },
    ])
    for (const { elapsedMs } of diagnostics) {
      expect(typeof elapsedMs).toBe('number')
      expect(elapsedMs).toBeGreaterThanOrEqual(0)
    }
    expect(requests).toHaveLength(2)
  })

  it('times out a silent connection and limits that source to two requests', async () => {
    serve((request) => {
      if (request.url.hostname === 'b.test') finish(request)
    })
    const downloader = transport({ probeConcurrency: 1, connectTimeoutMs: 20 })
    const path = await downloader.fetchVerified(download([a, b]), new AbortController().signal, ignoreProgress)
    expect(await readFile(path)).toEqual(originalBytes)
    expect(requests.map(request => request.url.hostname)).toEqual(['a.test', 'a.test', 'b.test'])
  })

  it.each(['valid-range', '200-on-range', 'changed-etag', 'bad-offset', 'wrong-total'])('handles %s after a broken response', async (fault) => {
    serve((request, index) => {
      if (request.url.hostname === 'b.test') {
        if (!request.options.headers || !('Range' in request.options.headers)) finish(request)
        return
      }
      if (index === 0) {
        request.respond(200, { etag }).write(originalBytes.subarray(0, split))
        return
      }
      if (fault === '200-on-range') {
        finish(request)
        return
      }
      const start = fault === 'bad-offset' ? split + 1 : split
      const total = fault === 'wrong-total' ? originalBytes.length + 1 : originalBytes.length
      request.respond(206, {
        etag: fault === 'changed-etag' ? '"replacement"' : etag,
        'content-range': `bytes ${start}-${originalBytes.length - 1}/${total}`,
      }).end(originalBytes.subarray(split))
    })
    let cut = false
    const path = await transport({ probeConcurrency: 1 }).fetchVerified(download([a, b]), new AbortController().signal, (progress) => {
      if (!cut && progress.bytes === split) {
        cut = true
        requests[0]?.disconnect('ECONNRESET')
      }
    })
    expect(cut).toBe(true)
    expect(requests[1]?.options.headers).toMatchObject({ Range: `bytes=${split}-`, 'If-Range': etag })
    expect(requests.map(request => request.url.hostname)).toEqual(
      fault === 'valid-range' || fault === '200-on-range' ? ['a.test', 'a.test'] : ['a.test', 'a.test', 'b.test'],
    )
    expect(await readFile(path)).toEqual(originalBytes)
  })

  it.each(['weak-etag', 'missing-etag'])('restarts after a break with %s', async (fault) => {
    serve((request, index) => {
      if (index === 0) {
        const headers = fault === 'weak-etag' ? { etag: 'W/"immutable-v1"' } : {}
        request.respond(200, headers).write(originalBytes.subarray(0, split))
      } else {
        finish(request)
      }
    })
    const path = await transport().fetchVerified(download(), new AbortController().signal, (progress) => {
      if (progress.bytes === split) requests[0]?.disconnect('ECONNRESET')
    })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.options.headers).not.toHaveProperty('Range')
    expect(await readFile(path)).toEqual(originalBytes)
  })

  it.each(['html', 'bad-hash', 'bad-cert', 'unlisted-hop', 'credential-hop', 'slow-drip', 'idle', 'overflow'])('leaves no accepted cache on %s', async (fault) => {
    const bytes = fault === 'html' ? Buffer.from('<html>mirror error</html>') : originalBytes
    serve((request) => {
      if (fault === 'html') request.respond(200, { 'content-type': 'text/html; charset=utf-8' }).end(bytes)
      if (fault === 'bad-hash') finish(request, Buffer.alloc(bytes.length, 'x'))
      if (fault === 'bad-cert') request.disconnect('CERT_HAS_EXPIRED')
      if (fault === 'unlisted-hop') request.respond(302, { location: 'https://outside.test/tool.whl' }).end()
      if (fault === 'credential-hop') request.respond(302, { location: 'https://some-user@a.test/tool.whl' }).end()
      if (fault === 'idle') request.respond(200).write(originalBytes.subarray(0, 1))
      if (fault === 'overflow') request.respond(200).end(Buffer.alloc(bytes.length + 1))
      if (fault === 'slow-drip') {
        const response = request.respond(200, { etag })
        const timer = setInterval(() => response.write('a'), 8)
        response.once('close', () => { clearInterval(timer) })
      }
    })

    const downloader = transport({ idleTimeoutMs: 40, totalTimeoutMs: 150 })
    const result = downloader.fetchVerified(download([a], bytes), new AbortController().signal, ignoreProgress)
    await expect(result).rejects.toMatchObject({ code: fault === 'slow-drip' ? 'MANAGED_DOWNLOAD_TIMEOUT' : 'MANAGED_DOWNLOAD_UNAVAILABLE' })
    expect(await readdir(root)).toEqual([])
    expect(requests.every(request => request.url.hostname === 'a.test')).toBe(true)
    expect(requests.every(request => request.options.rejectUnauthorized === true)).toBe(true)
  })

  it.runIf(process.platform === 'win32').each(['valid', 'corrupt'])('checks a %s cache file held open during refresh', async (state) => {
    serve((request) => { finish(request) })
    const downloader = transport()
    const signal = new AbortController().signal
    const cached = await downloader.fetchVerified(download(), signal, ignoreProgress)
    const contents = state === 'valid' ? originalBytes : Buffer.alloc(originalBytes.length)
    await writeFile(cached, contents)
    await using reader = await open(cached, 'r')
    const refresh = downloader.fetchVerified(download(), signal, ignoreProgress, { refresh: true })
    if (state === 'valid') await expect(refresh).resolves.toBe(cached)
    else await expect(refresh).rejects.toMatchObject({ code: 'MANAGED_DOWNLOAD_DISK' })
    expect(await reader.readFile()).toEqual(contents)
    expect(await readdir(root)).toEqual([basename(cached)])
    expect(requests).toHaveLength(2)
  })

  it('rechecks cached data and replaces a corrupt file', async () => {
    serve((request) => { finish(request) })
    const downloader = transport()
    const signal = new AbortController().signal
    const first = await downloader.fetchVerified(download(), signal, ignoreProgress)
    const second = await downloader.fetchVerified(download(), signal, ignoreProgress)
    expect(second).toBe(first)
    expect(requests).toHaveLength(1)
    await writeFile(first, Buffer.alloc(originalBytes.length))
    expect(await downloader.fetchVerified(download(), signal, ignoreProgress)).toBe(first)
    expect(requests).toHaveLength(2)
    expect(await readFile(first)).toEqual(originalBytes)
  })

  it('accepts an allowlisted redirect with anonymous HTTPS request options', async () => {
    serve((request) => {
      if (request.url.hostname === 'a.test') {
        request.respond(302, { location: 'https://cdn.test/tool.whl' }).end()
      } else {
        finish(request)
      }
    })
    const path = await transport().fetchVerified(download([{ ...a, redirects: ['cdn.test'] }]), new AbortController().signal, ignoreProgress)
    expect(await readFile(path)).toEqual(originalBytes)
    expect(requests.map(request => request.url.hostname)).toEqual(['a.test', 'cdn.test'])
    for (const { options } of requests) {
      expect(options).toMatchObject({
        agent: false,
        rejectUnauthorized: true,
        headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'DSH-Community-Desktop' },
      })
      expect(options.headers).not.toHaveProperty('Authorization')
      expect(options.headers).not.toHaveProperty('Cookie')
      expect(options.headers).not.toHaveProperty('Proxy-Authorization')
    }
  })

  it('limits redirects to three HTTPS hops', async () => {
    serve((request) => {
      const step = Number(request.url.searchParams.get('hop') ?? 0)
      request.respond(302, { location: `?hop=${step + 1}` }).end()
    })
    await expect(transport().fetchVerified(download(), new AbortController().signal, ignoreProgress)).rejects.toThrow()
    expect(requests.map(request => request.url.search)).toEqual(['', '?hop=1', '?hop=2', '?hop=3'])
    expect(await readdir(root)).toEqual([])
  })

  it('waits for Retry-After before reusing a rate-limited source', async () => {
    const times: number[] = []
    serve((request, index) => {
      times.push(performance.now())
      if (index === 0) request.respond(429, { 'retry-after': '1' }).end()
      else finish(request)
    })
    const path = await transport({ totalTimeoutMs: 3_000 }).fetchVerified(
      download(), new AbortController().signal, ignoreProgress,
    )
    expect(await readFile(path)).toEqual(originalBytes)
    expect(requests).toHaveLength(2)
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(975)
  })

  it('downloads from a third mirror during Retry-After', async () => {
    const c: Source = { url: 'https://c.test/tool.whl', redirects: [] }
    serve((request) => {
      if (request.url.hostname === 'a.test') {
        request.respond(429, { 'retry-after': '1' }).end()
      } else if (request.url.hostname === 'b.test') {
        request.respond(403).end()
      } else {
        const response = request.respond(200)
        const timer = setTimeout(() => response.end(originalBytes), 400)
        response.once('close', () => { clearTimeout(timer) })
      }
    })
    const downloader = transport({ idleTimeoutMs: 700, totalTimeoutMs: 1_200 })
    const path = await downloader.fetchVerified(download([a, b, c]), new AbortController().signal, ignoreProgress)
    expect(await readFile(path)).toEqual(originalBytes)
    expect(requests.map(request => request.url.hostname)).toEqual(['a.test', 'b.test', 'c.test'])
  })

  it('honors Retry-After without exceeding the download budget', async () => {
    serve((request) => {
      request.respond(429, { 'retry-after': '10' }).end()
    })
    const result = transport({ totalTimeoutMs: 150 }).fetchVerified(download(), new AbortController().signal, ignoreProgress)
    await expect(result).rejects.toThrow()
    expect(requests).toHaveLength(1)
    expect(await readdir(root)).toEqual([])
  })

  it('closes concurrent requests and discards staged bytes when cancelled', async () => {
    const controller = new AbortController()
    serve((request) => {
      if (request.url.hostname === 'a.test') request.respond(200, { etag }).write(originalBytes.subarray(0, split))
    })
    const result = transport().fetchVerified(download([a, b]), controller.signal, (progress) => {
      if (progress.bytes === split) controller.abort()
    })
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(requests).toHaveLength(2)
    expect(await readdir(root)).toEqual([])
  })

  it('does not start a request when the cache root is unusable', async () => {
    serve((request) => { finish(request) })
    const file = join(root, 'ordinary-file')
    await writeFile(file, 'unrelated')
    const downloader = createTransport(file, downloadConfig({}))
    await expect(downloader.fetchVerified(download(), new AbortController().signal, ignoreProgress)).rejects.toThrow()
    expect(requests).toHaveLength(0)
    expect(await readFile(file, 'utf8')).toBe('unrelated')
  })

  it('orders the same mirror origins across artifact versions only within one scope', async () => {
    const nextBytes = Buffer.from('next synthetic mirror archive')
    const nextSources = [a, b].map(source => ({ ...source, url: new URL('/v2/tool.whl', source.url).href }))
    serve((request) => {
      if (request.url.hostname === 'a.test') request.respond(403).end()
      else finish(request, request.url.pathname.startsWith('/v2/') ? nextBytes : originalBytes)
    })
    const downloader = transport({ probeConcurrency: 1 })
    const signal = new AbortController().signal
    const scope = { target: 'darwin-arm64', tool: 'ffmpeg', resource: 'archive' } as const
    await downloader.fetchVerified({ ...download([a, b]), scope }, signal, ignoreProgress)
    const next = { ...download(nextSources, nextBytes), key: 'ffmpeg-v2', scope }
    const second = await downloader.fetchVerified(next, signal, ignoreProgress)
    expect(await readFile(second)).toEqual(nextBytes)
    await rm(second)
    await downloader.fetchVerified({ ...next, scope: { ...scope, resource: 'metadata' } }, signal, ignoreProgress)
    expect(requests.map(request => request.url.hostname)).toEqual(['a.test', 'b.test', 'b.test', 'a.test', 'b.test'])
  })

  it('drops observations after the configured health window', async () => {
    serve((request) => {
      if (request.url.hostname === 'a.test') request.respond(503).end()
      else finish(request)
    })
    const downloader = transport({ probeConcurrency: 1, healthWindowMs: 10 })
    const signal = new AbortController().signal
    const first = await downloader.fetchVerified(download([a, b]), signal, ignoreProgress)
    await rm(first)
    await delay(30)
    await downloader.fetchVerified(download([a, b]), signal, ignoreProgress)
    expect(requests.map(request => request.url.hostname)).toEqual(['a.test', 'a.test', 'b.test', 'a.test', 'a.test', 'b.test'])
  })

})

it.each(['same', 'changed', 'corrupt'])('reopens an interrupted archive with a %s prefix or validator', async (kind) => {
  const controller = new AbortController()
  const item = { ...download(), resume: true, orderedSources: true }
  serve((request) => { request.respond(200, { etag }).write(originalBytes.subarray(0, split)) })
  await expect(transport().fetchVerified(item, controller.signal, ({ bytes }) => {
    if (bytes === split) controller.abort()
  })).rejects.toMatchObject({ name: 'AbortError' })
  const [name] = await readdir(root)
  expect(name).toMatch(/\.resume$/u)
  const saved = join(root, name!)
  const data = await readFile(saved)
  expect(data.includes(a.url)).toBe(false)
  expect(data.includes(etag)).toBe(false)
  if (kind === 'corrupt') {
    data[0] = 0
    await writeFile(saved, data)
  }
  serve((request, index) => {
    if (index === 1) {
      request.respond(200, { etag: kind === 'changed' ? '"new"' : etag }).end(originalBytes)
    } else if (index === 2) {
      request.respond(206, {
        etag, 'content-range': `bytes ${split}-${originalBytes.length - 1}/${originalBytes.length}`,
      }).end(originalBytes.subarray(split))
    } else finish(request)
  })
  const result = transport().fetchVerified({ ...item, sources: [b, a, { url: 'https://origin.test/file', redirects: [] }] },
    new AbortController().signal, ignoreProgress)
  const path = await result
  expect(await readFile(path)).toEqual(originalBytes)
  expect(await readdir(root)).toEqual([basename(path)])
  expect(requests.every(request => request.url.href === a.url)).toBe(true)
  if (kind === 'corrupt') {
    expect(requests).toHaveLength(4)
    expect(requests[3]?.options.headers).not.toHaveProperty('Range')
  }
  if (kind === 'changed') expect(requests).toHaveLength(2)
  else expect(requests[2]?.options.headers).toMatchObject({ Range: `bytes=${split}-`, 'If-Range': etag })
})

it('ranks verified mirrors across downloads while reserving the last origin for failures', async () => {
  const official = { url: 'https://origin.test/archive', redirects: [] }
  const item = { ...download([a, b, official]), orderedSources: true }
  const client = transport({ probeConcurrency: 1 })
  serve((request) => { if (request.url.href === a.url) request.respond(404).end(); else finish(request) })
  const signal = new AbortController().signal
  await rm(await client.fetchVerified(item, signal, ignoreProgress))
  await client.fetchVerified(item, signal, ignoreProgress)
  expect(requests.map(request => request.url.href)).toEqual([a.url, b.url, b.url])
})
