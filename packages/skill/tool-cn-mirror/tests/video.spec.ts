/** Compression through the registered community tool and a deterministic FFmpeg subprocess. */
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as Mirror from '../src/index.ts'
import type { ToolStore } from '../src/prepare.ts'

const store = vi.hoisted(() => ({
  prepare: vi.fn<ToolStore['prepare']>(), current: vi.fn<ToolStore['current']>(),
  isApprovedExecutable: (exe: string) => exe === process.execPath, close: async () => {},
}))
vi.mock('../src/prepare.ts', () => ({ createToolStore: () => store }))

const { afterLink, beforeUnlink, afterRemove } = vi.hoisted(() => ({
  afterLink: vi.fn<(destination: string) => void | Promise<void>>(),
  beforeUnlink: vi.fn<(path: string) => void | Promise<void>>(),
  afterRemove: vi.fn<(path: string) => void | Promise<void>>(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async link(source: string, destination: string) {
      await fs.link(source, destination)
      await afterLink(destination)
    },
    async unlink(path: string) {
      await beforeUnlink(path)
      await fs.unlink(path)
    },
    async rm(path: string, options: Parameters<typeof fs.rm>[1]) {
      await fs.rm(path, options)
      await afterRemove(path)
    },
  }
})

const exec = promisify(execFile)
const mediaName = '王小明 测试.mp4'
const outputName = '王小明 测试.compressed.mp4'
const limit = 20_000_000
const original = Buffer.from('synthetic video source')
type Fault = 'impossible' | 'truncated' | 'cancel' | 'missing-encoder' | 'retry' | 'decode-error'
  | 'workspace-move' | 'output-race' | 'snapshot-swap' | 'snapshot-swap-after-read' | 'audio-masks-short-video' | 'audio-decode-error'

// The fixture receives the same media paths and flags as FFmpeg and owns the file side effects.
const ffmpeg = `
  const fs = require('node:fs')
  const [fault, count, ...args] = process.argv.slice(1)
  const local = value => value.replace(/^file:/, '')
  if (args.includes('-encoders')) {
    console.log(fault === 'missing-encoder' ? '' : ' V....D libx264     H.264\\n A..... aac         AAC')
  } else {
    const source = local(args[args.indexOf('-i') + 1])
    const encode = args.includes('-b:v')
    if (!fs.statSync(source).isFile()) process.exit(1)
    if (encode) {
      const size = fault === 'impossible' || (fault === 'retry' && count === '1') ? 20_000_001 : 1200
      fs.writeFileSync(local(args.at(-1)), Buffer.alloc(size, 3), { flag: 'wx' })
    }
    if (!encode && source.endsWith('output.mp4') && fault === 'decode-error') process.exit(1)
    const hasAudio = args.includes('0:a:0?')
    if (!encode && source.endsWith('output.mp4') && hasAudio && !args.includes('-progress') && fault === 'audio-decode-error') process.exit(1)
    const readingOutput = !encode && source.endsWith('output.mp4')
    let micros = 10_000_000
    if (readingOutput && fault === 'audio-masks-short-video' && !hasAudio) micros = 6_000_000
    if (readingOutput && fault === 'truncated') micros = 9_400_000
    process.stdout.write(['frame=240', 'out_time_us=' + micros, 'progress=end', ''].join(String.fromCharCode(10)))
  }
`

async function boot(fault?: Fault, mode = 'workspace-write') {
  store.prepare.mockReset()
  store.current.mockReset()
  afterLink.mockReset()
  beforeUnlink.mockReset()
  afterRemove.mockReset()
  const root = await realpath(await mkdtemp(join(tmpdir(), '视频 B7 ')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, mediaName), original)
  const controller = new AbortController()
  let encodes = 0
  let downloads = 0
  let installed = false
  let workspaceRoot = root
  const ready = { id: 'ffmpeg', origin: 'managed', version: '9', exe: process.execPath } as const
  async function replaceSnapshot() {
    const name = (await readdir(root)).find(file => file.startsWith('.dsh-video-'))
    if (!name) throw new Error('No staged video')
    const replacement = join(root, name, 'replacement')
    await writeFile(replacement, Buffer.alloc(original.length, 8))
    const input = join(root, name, 'input')
    // Windows permits moving the open snapshot but not overwriting it in place.
    if (process.platform === 'win32') await rename(input, join(root, name, 'previous'))
    await rename(replacement, input)
  }
  store.prepare.mockImplementation(async ({ id, notify }) => {
    expect(id).toBe('ffmpeg')
    if (!installed) {
      downloads++
      notify({ phase: 'fetch', bytes: 1, total: 2, host: 'mirror.invalid' })
      if (fault === 'snapshot-swap') await replaceSnapshot()
      installed = true
    }
    return ready
  })
  store.current.mockImplementation(async () => installed ? ready : undefined)
  const revokeWrite = () => { mode = 'read-only' }
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: 'desktop', dir: root, patchPath: '', installAnchor: '', cwd: root, home: root,
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.provide('deepseekAuthBilling', () => 'key')
  ctx.provide('communityToolTarget', 'darwin-arm64')
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode, workspaceRoot }) })
  const confine = vi.fn(async (argv: readonly string[]) => ({ argv, runnerFailureRules: [], denialSignatures: [] }))
  ctx.provide('sandbox', { confine })
  const invoked: string[][] = []
  ctx.provide('subprocess', { spawn: ({ argv, cwd, signal }: SubprocessSpawnSpec) => {
    const [exe, ...args] = argv
    if (!exe) throw new Error('Missing executable')
    expect(exe).toBe(ready.exe)
    invoked.push(args)
    let stdout = ''
    if (args.includes('-b:v')) encodes++
    return {
      done: exec(exe, ['-e', ffmpeg, fault ?? '', String(encodes), ...args], { cwd, signal })
        .then(async (result) => {
          stdout = result.stdout
          if (args.includes('-b:v') && fault === 'cancel') controller.abort()
          if (args.includes('-b:v') && fault === 'workspace-move') workspaceRoot = tmpdir()
          if (args.includes('-b:v') && fault === 'output-race') await writeFile(join(root, outputName), 'other call')
          if (invoked.length === 2 && fault === 'snapshot-swap-after-read') await replaceSnapshot()
          return { exitCode: 0 }
        }, () => ({ exitCode: 1 })),
      collected: { stdout: { readFrom: () => ({ text: stdout }) } },
    }
  } })
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(Mirror)
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('b7-video') })
  session.append('turn/start', { turn: 1 })
  const agent = await scopedAgent(ctx, session)
  const answer = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalOutcome> => 'allowed-once')
  ctx.on('approval/request', answer)
  let callId = 0
  function call(input = mediaName, maxBytes = limit, extra = {}) {
    return executeToolFixture(ctx, {
      callId: brandString<ToolCallId>(String(++callId)), name: 'cn_video_compress',
      arguments: { input, maxBytes, ...extra }, agent, signal: controller.signal,
    })
  }
  return { call, root, controller, revokeWrite, answer, invoked, confine, downloads: () => downloads, encodes: () => encodes }
}

it('compresses under 20 MB without ffprobe, validates the entire result and reuses FFmpeg', async () => {
  const { root, call, downloads, invoked, confine } = await boot()
  const file = join(root, outputName)
  expect(await call()).toMatchObject({ isError: false, value: { file, bytes: 1200, durationMs: 10_000 } })
  expect(await readFile(join(root, mediaName))).toEqual(original)
  expect((await lstat(file)).size).toBeLessThanOrEqual(limit)
  const checks = invoked.filter(args => args.includes('-progress') && args.includes('null'))
  expect(checks).toHaveLength(2)
  expect(checks.every(args => args.includes('-xerror') && args.includes('-protocol_whitelist'))).toBe(true)
  expect(invoked.every(args => !args.includes('ffprobe'))).toBe(true)
  expect(confine).toHaveBeenCalled()
  expect(downloads()).toBe(1)
  const second = '第二个 视频.mp4'
  await writeFile(join(root, second), original)
  expect(await call(second)).toMatchObject({ isError: false })
  expect(downloads()).toBe(1)
  expect((await readdir(root)).toSorted()).toEqual([mediaName, outputName, '第二个 视频.compressed.mp4', second].toSorted())
})

it('makes one lower bitrate retry on an oversized transcode', async () => {
  const { call, invoked, encodes } = await boot('retry')
  expect(await call()).toMatchObject({ isError: false, value: { bytes: 1200 } })
  expect(encodes()).toBe(2)
  const bitrates = invoked.filter(args => args.includes('-b:v')).map(args => Number(args[args.indexOf('-b:v') + 1]))
  expect(bitrates[1]).toBeLessThan(bitrates[0] ?? 0)
})

it.each([
  ['impossible', 'CN_VIDEO_LIMIT_UNREACHABLE', 2],
  ['truncated', 'CN_VIDEO_VALIDATION_FAILED', 1],
  ['decode-error', 'CN_VIDEO_VALIDATION_FAILED', 1],
  ['audio-masks-short-video', 'CN_VIDEO_VALIDATION_FAILED', 1],
  ['audio-decode-error', 'CN_VIDEO_VALIDATION_FAILED', 1],
  ['missing-encoder', 'CN_VIDEO_ENCODERS_UNAVAILABLE', 0],
  ['workspace-move', 'CN_VIDEO_WORKSPACE_CHANGED', 1],
] as const)('rejects %s and removes the private files', async (fault, code, attempts) => {
  const { call, root, encodes } = await boot(fault)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code } } })
  expect(encodes()).toBe(attempts)
  expect(await readdir(root)).toEqual([mediaName])
  expect(await readFile(join(root, mediaName))).toEqual(original)
})

it('removes the unfinished output on cancellation', async () => {
  const { call, root, encodes } = await boot('cancel')
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'ABORTED' } } })
  expect(encodes()).toBe(1)
  expect(await readdir(root)).toEqual([mediaName])
})

it('denies read-only Sessions and rejected approval before any FFmpeg work', async () => {
  const readOnly = await boot(undefined, 'read-only')
  expect(await readOnly.call()).toMatchObject({ isError: true, error: { info: { code: 'MANAGED_TOOL_READ_ONLY' } } })
  expect(readOnly.answer).not.toHaveBeenCalled()
  const rejected = await boot()
  rejected.answer.mockResolvedValueOnce('rejected')
  expect(await rejected.call()).toMatchObject({ isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  expect(rejected.answer.mock.calls[0]?.[0].reason).toMatch(/Compress.*(22625837|38893844)/u)
  expect(store.prepare).not.toHaveBeenCalled()
})

it('keeps an existing result and rejects destination or FFmpeg override arguments', async () => {
  const { call, root, encodes } = await boot()
  const output = join(root, outputName)
  await writeFile(output, 'keep')
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_OUTPUT_EXISTS' } } })
  expect(await call(mediaName, limit, { flags: ['-y'] })).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
  expect(await readFile(output, 'utf8')).toBe('keep')
  expect(encodes()).toBe(0)
  expect(store.prepare).not.toHaveBeenCalled()
})

it('blocks protocols, indirect formats, and paths outside the workspace before downloading', async () => {
  const { call, root } = await boot()
  await writeFile(join(root, 'playlist.m3u8'), '#EXTM3U')
  for (const input of ['http://example.test/video.mp4', 'file:inside.mp4', '../outside.mp4', 'playlist.m3u8']) {
    expect(await call(input)).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_INPUT_INVALID' } } })
  }
  expect(await call(mediaName, 0)).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
  expect(store.prepare).not.toHaveBeenCalled()
})

it.skipIf(process.platform === 'win32')('rejects a symlink input and a read-only output directory', async () => {
  const { call, root } = await boot()
  await symlink(join(root, mediaName), join(root, 'linked.mp4'))
  expect(await call('linked.mp4')).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_INPUT_INVALID' } } })
  await chmod(root, 0o500)
  try {
    expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_FILE_ACCESS' } } })
    expect(store.prepare).not.toHaveBeenCalled()
  } finally {
    await chmod(root, 0o700)
  }
})

it('does not overwrite a result created by another operation during encoding', async () => {
  const { call, root } = await boot('output-race')
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_OUTPUT_EXISTS' } } })
  expect(await readFile(join(root, outputName), 'utf8')).toBe('other call')
  expect((await readdir(root)).toSorted()).toEqual([mediaName, outputName].toSorted())
})

it.each([
  ['snapshot-swap', 0],
  ['snapshot-swap-after-read', 2],
] as const)('rejects a same-size replacement of the input snapshot (%s)', async (fault, runs) => {
  const { call, root, invoked } = await boot(fault)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_INPUT_CHANGED' } } })
  expect(invoked).toHaveLength(runs)
  expect(await readdir(root)).toEqual([mediaName])
  expect(await readFile(join(root, mediaName))).toEqual(original)
})

it('preserves a concurrent save that lands at the destination when cancellation follows publication', async () => {
  const { call, root, controller } = await boot()
  const output = join(root, outputName)
  const editorFile = join(root, 'editor-save.mp4')
  await writeFile(editorFile, 'concurrent save')
  afterLink.mockImplementationOnce(() => { controller.abort() })

  const ready = Promise.withResolvers<undefined>()
  const save = ready.promise.then(() => rename(editorFile, output))
  beforeUnlink.mockImplementationOnce(async () => {
    ready.resolve(undefined)
    await save
  })
  const result = await call().finally(() => { ready.resolve(undefined) })
  await save

  expect(await readFile(output, 'utf8')).toBe('concurrent save')
  expect(result).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_DELIVERY_UNCERTAIN' } } })
  expect(beforeUnlink).not.toHaveBeenCalled()
  expect((await readdir(root)).toSorted()).toEqual([mediaName, outputName].toSorted())
})

it('rechecks the identity of the published file after staging cleanup', async () => {
  const { call, root } = await boot()
  const output = join(root, outputName)
  const editorFile = join(root, 'editor-save.mp4')
  const content = Buffer.alloc(1200, 8)
  await writeFile(editorFile, content)
  afterRemove.mockImplementationOnce(async () => rename(editorFile, output))
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_DELIVERY_UNCERTAIN' } } })
  expect(await readFile(output)).toEqual(content)
  expect((await readdir(root)).toSorted()).toEqual([mediaName, outputName].toSorted())
})

it('rechecks write authorization after staging cleanup', async () => {
  const { call, root, revokeWrite } = await boot()
  afterRemove.mockImplementationOnce(revokeWrite)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_DELIVERY_UNCERTAIN' } } })
  expect(await readFile(join(root, outputName))).toEqual(Buffer.alloc(1200, 3))
  expect((await readdir(root)).toSorted()).toEqual([mediaName, outputName].toSorted())
})

it('preserves the published file when cleanup reports a failure', async () => {
  const { call, root } = await boot()
  afterRemove.mockImplementationOnce(() => { throw new Error('injected cleanup failure') })
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_VIDEO_DELIVERY_UNCERTAIN' } } })
  expect(await readFile(join(root, outputName))).toEqual(Buffer.alloc(1200, 3))
})
