import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { checkChannel } from './check-channel.ts'

const url = 'https://downloads.example.test/release/preview.dmg'
const cdn = 'https://cdn.example.test/preview.dmg'
const body = Buffer.alloc(6_000, 0x95)
const item = {
  url,
  hosts: ['downloads.example.test', 'cdn.example.test'],
  bytes: body.length,
  sha256: createHash('sha256').update(body).digest('hex'),
}

afterEach(() => vi.unstubAllGlobals())

it.each([
  ['login', () => new Response(null, { status: 401 })],
  ['missing', () => new Response(null, { status: 404 })],
  ['html', () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } })],
  ['html served as a binary', () => new Response(Buffer.from('  <!DOCTYPE html>'.padEnd(body.length)), {
    headers: { 'content-type': 'application/octet-stream' },
  })],
  ['external hop', () => Response.redirect('https://outside.example.test/preview.dmg')],
  ['HTTP downgrade', () => Response.redirect('http://cdn.example.test/preview.dmg')],
  ['truncated', () => new Response(body.subarray(0, -1))],
  ['oversized', () => new Response(Buffer.alloc(body.length + 1, 0x95))],
  ['wrong hash', () => new Response(Buffer.alloc(body.length, 0x96))],
  ['unexpected encoding', () => new Response(body, { headers: { 'content-encoding': 'gzip' } })],
])('reports a failed full check for %s', async (_name, respond) => {
  const fetch = vi.fn(respond)
  vi.stubGlobal('fetch', fetch)
  expect(await checkChannel(item, 'full', new AbortController().signal)).toMatchObject({ state: 'failed' })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it.each([
  'https://outside.example.test/preview.dmg',
  'https://name:pass@downloads.example.test/preview.dmg',
  'https://downloads.example.test/preview.dmg?token=secret',
  'https://downloads.example.test:8443/preview.dmg',
  'http://downloads.example.test/preview.dmg',
])('rejects malformed or unapproved starting URL %s before making a request', async (start) => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await checkChannel({ ...item, url: start }, 'full', new AbortController().signal)).toMatchObject({ state: 'failed' })
  expect(fetch).not.toHaveBeenCalled()
})

it('follows approved anonymous HTTPS redirects and verifies full size and digest', async () => {
  const destination = `${cdn}?temporary=opaque`
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.redirect(destination))
    .mockResolvedValueOnce(new Response(body))
  vi.stubGlobal('fetch', fetch)
  const signal = new AbortController().signal
  expect(await checkChannel(item, 'full', signal)).toEqual({
    state: 'verified',
    host: 'cdn.example.test',
    bytes: body.length,
  })
  expect(fetch.mock.calls.map(([target]) => target)).toEqual([new URL(url), new URL(destination)])
  for (const [, request] of fetch.mock.calls) {
    expect(request).toMatchObject({ redirect: 'manual', credentials: 'omit' })
    const headers = new Headers(request?.headers)
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('cookie')).toBeNull()
    expect(headers.get('range')).toBeNull()
  }
})

it('stops at three redirects', async () => {
  const fetch = vi.fn(() => Response.redirect(cdn))
  vi.stubGlobal('fetch', fetch)
  expect(await checkChannel(item, 'range', new AbortController().signal)).toMatchObject({ state: 'failed' })
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('reports a sample after receiving the requested 4 KiB', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body.subarray(0, 4096), {
    status: 206,
    headers: { 'content-range': 'bytes 0-4095/6000' },
  }))
  vi.stubGlobal('fetch', fetch)
  expect(await checkChannel(item, 'range', new AbortController().signal)).toEqual({
    state: 'sampled',
    host: 'downloads.example.test',
    bytes: 4096,
  })
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('range')).toBe('bytes=0-4095')
})

it('samples a small complete response as range evidence', async () => {
  const file = body.subarray(0, 16)
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(file, { status: 206, headers: { 'content-range': 'bytes 0-15/16' } }),
  )
  vi.stubGlobal('fetch', fetch)
  expect(await checkChannel({ ...item, bytes: file.length }, 'range', new AbortController().signal)).toMatchObject({
    state: 'sampled',
    bytes: file.length,
  })
})

it.each([
  [200, null],
  [206, null],
  [206, 'bytes 0-4095/9000'],
  [206, 'bytes 2-4097/6000'],
])('cancels rejected range responses without reading the body (HTTP %s, range %s)', async (status, range) => {
  const cancel = vi.fn()
  const pull = vi.fn()
  const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
  const headers = new Headers()
  if (range) headers.set('content-range', range)
  vi.stubGlobal('fetch', vi.fn(() => new Response(stream, { status, headers })))
  expect(await checkChannel(item, 'range', new AbortController().signal)).toMatchObject({ state: 'failed' })
  expect(cancel).toHaveBeenCalled()
  expect(pull).not.toHaveBeenCalled()
})

it('honors cancellation before requesting bytes', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await checkChannel(item, 'full', AbortSignal.abort())).toMatchObject({ state: 'failed' })
  expect(fetch).not.toHaveBeenCalled()
})

it('fails the CLI check for an empty list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-channel-check-'))
  const script = fileURLToPath(new URL('./check-channel.ts', import.meta.url))
  try {
    const list = join(dir, 'channels.json')
    writeFileSync(list, '[]\n')
    const result = spawnSync(process.execPath, [script, '--mode', 'range', '--channels', list], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('No channels configured')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('rejects an expired CI sampling day before checking the channel list', () => {
  const script = fileURLToPath(new URL('./check-channel.ts', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--mode', 'range', '--utc-day', '2000-01-01'], {
    encoding: 'utf8',
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Sampling UTC day has expired')
})
