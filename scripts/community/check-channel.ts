/** Anonymous checks of a public artifact against a reviewed file identity. */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

/** Fixed HTTPS file URL, approved redirect hosts, byte count and independent SHA-256. */
export interface Channel {
  url: string
  hosts: string[]
  bytes: number
  sha256: string
}

type Mode = 'range' | 'full'
type CheckResult = {
  state: 'listed' | 'sampled' | 'verified' | 'failed'
  host: string
  bytes: number
}

const sampleBytes = 4096
const maxRedirects = 3
const redirects = new Set([301, 302, 303, 307, 308])
const publicHostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const sha256Pattern = /^[a-f\d]{64}$/i
const htmlType = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i
const htmlPrefix = /^\s*(?:<!--|<!doctype\s+html\b|<(?:html|head|body|title|meta|script|form|iframe)\b)/i

function approvedUrl(url: URL, hosts: string[]): boolean {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && !url.href.includes('#') && publicHostname.test(url.hostname) && hosts.includes(url.hostname)
}

function validResponse(response: Response, mode: Mode, expectedBytes: number, totalBytes: number): boolean {
  const encoding = response.headers.get('content-encoding')
  const contentType = response.headers.get('content-type')
  const contentLength = response.headers.get('content-length')
  if (response.headers.has('www-authenticate')
    || (encoding !== null && encoding.toLowerCase() !== 'identity')
    || (contentType !== null && htmlType.test(contentType))
    || (contentLength !== null && contentLength !== String(expectedBytes))) return false
  if (mode === 'full') return response.status === 200 && !response.headers.has('content-range')
  return response.status === 206
    && response.headers.get('content-range') === `bytes 0-${expectedBytes - 1}/${totalBytes}`
}

async function readResponse(
  body: NonNullable<Response['body']>,
  mode: Mode,
  expectedBytes: number,
  expectedDigest: string,
  result: CheckResult,
): Promise<void> {
  const reader = body.getReader()
  const digest = mode === 'full' ? createHash('sha256') : undefined
  const prefix = Buffer.alloc(Math.min(512, expectedBytes))
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const start = result.bytes
      result.bytes += value.byteLength
      if (result.bytes > expectedBytes) return
      if (start < prefix.length) {
        prefix.set(value.subarray(0, prefix.length - start), start)
        if (htmlPrefix.test(prefix.toString('utf8'))) return
      }
      digest?.update(value)
    }
    if (result.bytes !== expectedBytes) return
    if (digest && digest.digest('hex') !== expectedDigest.toLowerCase()) return
    result.state = mode === 'range' ? 'sampled' : 'verified'
  } finally {
    await Promise.allSettled([reader.cancel()])
    reader.releaseLock()
  }
}

/**
 * Check one artifact with bounded redirects and a request deadline.
 * @param item - Reviewed URL, hosts, byte count and digest.
 * @param mode - Sample the prefix or verify the complete artifact.
 * @param signal - Signal that cancels network and body reads.
 * @returns Check state, last requested host and bytes read from the file response.
 */
export async function checkChannel(item: Channel, mode: Mode, signal: AbortSignal): Promise<CheckResult> {
  const result: CheckResult = { state: 'failed', host: '', bytes: 0 }
  if (!Number.isSafeInteger(item.bytes) || item.bytes < 1 || !sha256Pattern.test(item.sha256)) return result
  const deadlineMs = mode === 'range' ? 20_000 : 600_000
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)])
  const headers = new Headers({ 'accept-encoding': 'identity' })
  const expectedBytes = mode === 'range' ? Math.min(sampleBytes, item.bytes) : item.bytes
  if (mode === 'range') headers.set('range', `bytes=0-${expectedBytes - 1}`)
  try {
    let url = new URL(item.url)
    if (url.href.includes('?')) return result
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (!approvedUrl(url, item.hosts)) return result
      deadline.throwIfAborted()
      result.host = url.hostname
      const response = await fetch(url, { redirect: 'manual', credentials: 'omit', headers, signal: deadline })
      if (redirects.has(response.status)) {
        await response.body?.cancel()
        const location = response.headers.get('location')
        if (!location || hop === maxRedirects) return result
        url = new URL(location, url)
        continue
      }
      if (!response.body || !validResponse(response, mode, expectedBytes, item.bytes)) {
        await response.body?.cancel()
        return result
      }
      await readResponse(response.body, mode, expectedBytes, item.sha256, result)
      return result
    }
  } catch {
    // Transport, cancellation and malformed redirect errors are channel failures. URLs stay out of logs.
    return result
  }
  return result
}

function isChannel(input: unknown): input is Channel {
  return typeof input === 'object' && input !== null
    && 'url' in input && typeof input.url === 'string'
    && 'hosts' in input && Array.isArray(input.hosts)
    && input.hosts.every((host: unknown) => typeof host === 'string' && publicHostname.test(host))
    && 'bytes' in input && typeof input.bytes === 'number'
    && 'sha256' in input && typeof input.sha256 === 'string'
}

async function runCli(): Promise<number> {
  const options = {
    mode: { type: 'string', default: 'range' },
    channels: { type: 'string' },
    'utc-day': { type: 'string' },
  } as const
  let values
  try {
    ({ values } = parseArgs({ options }))
  } catch {
    console.error('Usage: check-channel.ts [--mode range|full] [--channels diagnostic-list.json] [--utc-day YYYY-MM-DD]')
    return 1
  }
  const { mode, channels } = values
  if (mode !== 'range' && mode !== 'full') {
    console.error('Expected --mode range or --mode full')
    return 1
  }
  let signal = new AbortController().signal
  const utcDay = values['utc-day']
  if (utcDay !== undefined) {
    if (mode !== 'range' || channels !== undefined) {
      console.error('--utc-day requires range mode and the distribution list')
      return 1
    }
    const now = Date.now()
    const midnight = new Date(now)
    if (utcDay !== midnight.toISOString().slice(0, 10)) {
      console.error('Sampling UTC day has expired or is invalid')
      return 1
    }
    midnight.setUTCHours(24, 0, 0, 0)
    signal = AbortSignal.timeout(midnight.getTime() - now)
  }
  let input: unknown
  try {
    const contents = await readFile(channels ?? new URL('./channels.json', import.meta.url), 'utf8')
    input = JSON.parse(contents)
  } catch {
    console.error('Could not read the channel list as JSON')
    return 1
  }
  if (!Array.isArray(input) || !input.every(isChannel)) {
    console.error('Invalid channel list entries')
    return 1
  }
  if (input.length === 0) {
    console.error('No channels configured')
    return 1
  }
  const source = channels === undefined ? 'distribution' : 'diagnostic'
  let failed = false
  for (const item of input) {
    const checked = await checkChannel(item, mode, signal)
    const sha256 = checked.state === 'verified' ? item.sha256.toLowerCase() : undefined
    console.log(JSON.stringify({ source, mode, ...checked, sha256 }))
    if (checked.state === 'failed') failed = true
  }
  return failed ? 1 : 0
}

if (import.meta.main) process.exitCode = await runCli()
