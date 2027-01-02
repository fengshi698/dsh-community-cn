/** Registered GitHub file tool with isolated workspace and HTTP fixtures. */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import type { IncomingHttpHeaders } from 'node:http'
import type { RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import * as Mirror from '../src/index.ts'
import type { DownloadConfig } from '../src/transport.ts'

const { get } = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('node:https', () => ({ default: { get } }))
const { afterLink, beforeUnlink } = vi.hoisted(() => ({
  afterLink: vi.fn<(_destination: string) => void | Promise<void>>(),
  beforeUnlink: vi.fn<(_destination: string) => void | Promise<void>>(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async link(source: string, destination: string) {
      await fs.link(source, destination)
      await afterLink(destination)
    },
    async unlink(destination: string) {
      await beforeUnlink(destination)
      await fs.unlink(destination)
    },
  }
})

const url = 'https://raw.githubusercontent.com/example/project/0123456789abcdef0123456789abcdef01234567/notes.txt'
const data = Buffer.from('public file')
const record = {
  kind: 'raw' as const, url, bytes: data.length,
  sha256: createHash('sha256').update(data).digest('hex'), contentTypes: ['text/plain'],
}

class Response extends PassThrough {
  readonly headersDistinct: Record<string, string[]>
  readonly statusCode = 200

  constructor(readonly headers: IncomingHttpHeaders) {
    super()
    this.headersDistinct = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [String(value)]]))
  }
}

function serve(bytes = data, contentType = 'text/plain', end = true, beforeResponse: () => void = () => undefined) {
  get.mockImplementation((_url: URL, options: RequestOptions, callback: (response: Response) => void) => {
    const request = new EventEmitter()
    const response = new Response({ 'content-type': contentType })
    let closed = false
    function destroy() {
      if (closed) return
      closed = true
      options.signal?.removeEventListener('abort', destroy)
      response.destroy()
      queueMicrotask(() => request.emit('close'))
    }
    options.signal?.addEventListener('abort', destroy, { once: true })
    queueMicrotask(() => {
      beforeResponse()
      callback(response)
      if (end) response.end(bytes)
      else response.write(bytes)
    })
    return Object.assign(request, { destroy })
  })
}

beforeEach(() => {
  get.mockReset()
  afterLink.mockReset()
  beforeUnlink.mockReset()
})

async function boot(opts: {
  mode?: 'workspace-write' | 'read-only' | 'danger-full-access'
  profile?: 'desktop' | 'web'
  download?: Partial<DownloadConfig>
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh public fixtures ')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  await mkdir(workspace)
  await mkdir(home)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: opts.profile ?? 'desktop', dir: home, home, cwd: workspace, patchPath: '', installAnchor: '',
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.provide('deepseekAuthBilling', () => 'account')
  ctx.provide('communityToolTarget', 'darwin-arm64')
  let currentWorkspace = workspace
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: opts.mode ?? 'workspace-write', workspaceRoot: currentWorkspace }) })
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(Mirror, { publicFiles: [record], download: { idleTimeoutMs: 40, totalTimeoutMs: 400, ...opts.download } })
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('c2-files') })
  session.append('turn/start', { turn: 1 })
  const agent = await scopedAgent(ctx, session)
  const answer = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalOutcome> => 'allowed-once')
  ctx.on('approval/request', answer)
  let callId = 0
  const signal = new AbortController()
  function call(arguments_: object = { url, output: '新的 文件.txt' }, name = 'cn_github_download') {
    return executeToolFixture(ctx, {
      callId: brandString<ToolCallId>(String(++callId)), name, arguments: arguments_, agent, signal: signal.signal,
    })
  }
  return { answer, call, home, signal, workspace, changeWorkspace: () => { currentWorkspace = home } }
}

it('publishes exact bytes from a Host-added record through the Desktop tool', async () => {
  const { answer, call, workspace } = await boot()
  serve()
  const file = join(workspace, '新的 文件.txt')
  expect(await call()).toMatchObject({ isError: false, value: { file, verified: true } })
  expect(await readFile(file)).toEqual(data)
  expect(answer).toHaveBeenCalledOnce()
  expect(get.mock.calls.map(call => String(call[0]))).toEqual([url])
})

it('imports only the explicit workspace file and keeps its original without making a request', async () => {
  const { answer, call, workspace } = await boot({ mode: 'danger-full-access' })
  const input = '手动下载.txt'
  await writeFile(join(workspace, input), data)
  expect(await call({ url, input, output: 'local.txt' })).toMatchObject({ isError: false, value: { verified: true } })
  expect(await readFile(join(workspace, input))).toEqual(data)
  expect(await readFile(join(workspace, 'local.txt'))).toEqual(data)
  expect(answer).toHaveBeenCalledOnce()
  expect(get).not.toHaveBeenCalled()
})

it('rejects a changed offline source and never falls back to a request', async () => {
  const { call, workspace } = await boot()
  await writeFile(join(workspace, 'corrupt.txt'), Buffer.alloc(data.length))
  expect(await call({ url, input: 'corrupt.txt', output: 'local.txt' })).toMatchObject({
    isError: true, error: { info: { code: 'CN_GITHUB_FILE_MISMATCH' } },
  })
  expect(await readdir(workspace)).toEqual(['corrupt.txt'])
  expect(get).not.toHaveBeenCalled()
})

it.each(['html', 'wrong-type', 'corrupt', 'partial'])('rejects %s and removes unfinished files', async (fault) => {
  const { call, home, workspace } = await boot()
  if (fault === 'html') serve(data, 'text/html')
  if (fault === 'wrong-type') serve(data, 'application/zip')
  if (fault === 'corrupt') serve(Buffer.alloc(data.length))
  if (fault === 'partial') serve(data.subarray(0, 3))
  const result = await call()
  expect(result).toMatchObject({ isError: true, error: { info: { code: 'MANAGED_DOWNLOAD_UNAVAILABLE' } } })
  expect(await readdir(workspace)).toEqual([])
  expect(await readdir(join(home, 'tool-downloads'))).toEqual([])
})

it('requires a Host pin and rejects model-supplied digests or proxies before sending requests', async () => {
  const { call, workspace } = await boot()
  const output = 'out.txt'
  expect(await call({ url: url.replace('notes.txt', 'other.txt'), output })).toMatchObject({
    isError: true, error: { info: { code: 'CN_GITHUB_FILE_UNPINNED' } },
  })
  expect(await call({ url, output, sha256: record.sha256 })).toMatchObject({
    isError: true, error: { info: { code: 'INVALID_ARGS' } },
  })
  expect(get).not.toHaveBeenCalled()
  expect(await readdir(workspace)).toEqual([])
})

it('preserves an existing destination and refuses symlinks, traversal, and aliases', async () => {
  const { call, workspace, home } = await boot()
  await writeFile(join(workspace, 'original.txt'), 'old')
  await writeFile(join(home, 'outside.txt'), data)
  const link = join(workspace, 'link.txt')
  try {
    await symlink(join(home, 'outside.txt'), link, 'file')
  } catch (cause) {
    // Windows junctions exercise final-component link rejection without symlink privileges.
    if (process.platform !== 'win32' || !(cause instanceof Error) || !('code' in cause) || cause.code !== 'EPERM') throw cause
    await symlink(home, link, 'junction')
  }
  await symlink(home, join(workspace, 'linked'), 'junction')
  expect(await call({ url, output: 'original.txt' })).toMatchObject({
    isError: true, error: { info: { code: 'CN_GITHUB_OUTPUT_EXISTS' } },
  })
  for (const args of [
    { output: 'link.txt' }, { output: 'linked/out.txt' }, { output: '../out.txt' },
    { output: 'out.txt', input: 'link.txt' }, { output: 'out.txt', input: 'linked/outside.txt' },
    { output: 'out.txt', input: '../home/outside.txt' },
  ]) {
    expect(await call({ url, ...args })).toMatchObject({ isError: true })
  }
  expect(get).not.toHaveBeenCalled()
  expect(await readFile(join(workspace, 'original.txt'), 'utf8')).toBe('old')
  expect(await readFile(join(home, 'outside.txt'))).toEqual(data)
  expect(await readdir(workspace)).toHaveLength(3)
})

it('denies read-only and externally rejected calls before network or workspace writes', async () => {
  const readOnly = await boot({ mode: 'read-only' })
  expect(await readOnly.call()).toMatchObject({ isError: true, error: { info: { code: 'MANAGED_TOOL_READ_ONLY' } } })
  const rejected = await boot()
  rejected.answer.mockResolvedValue('rejected')
  expect(await rejected.call()).toMatchObject({ isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  expect(get).not.toHaveBeenCalled()
  expect(await readdir(rejected.workspace)).toEqual([])
})

it('does not expose public downloads in the Web profile', async () => {
  const { call } = await boot({ profile: 'web' })
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
  expect(get).not.toHaveBeenCalled()
})

it('cancels an interrupted transfer and removes its private workspace and download files', async () => {
  const { call, home, signal, workspace } = await boot()
  serve(data.subarray(0, 3), 'text/plain', false, () => { signal.abort() })
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'ABORTED' } } })
  expect(get).toHaveBeenCalledOnce()
  expect(await readdir(workspace)).toEqual([])
  expect(await readdir(join(home, 'tool-downloads'))).toEqual([])
})

it('stops before workspace publication when the authorized directory changes during the request', async () => {
  const { call, changeWorkspace, workspace } = await boot()
  serve(data, 'text/plain', true, changeWorkspace)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_WORKSPACE_CHANGED' } } })
  expect(await readdir(workspace)).toEqual([])
})

it('preserves the published file if the Session changes workspace during publication', async () => {
  const { call, changeWorkspace, home, workspace } = await boot()
  serve()
  afterLink.mockImplementationOnce(changeWorkspace)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_DELIVERY_UNCERTAIN' } } })
  expect(await readdir(workspace)).toEqual(['新的 文件.txt'])
  expect(await readFile(join(workspace, '新的 文件.txt'))).toEqual(data)
  expect(await readdir(home)).toEqual(['tool-downloads'])
})

it('reports uncertain delivery and preserves the file if cancelled during publication', async () => {
  const { call, signal, workspace } = await boot()
  serve()
  afterLink.mockImplementationOnce(() => { signal.abort() })
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_DELIVERY_UNCERTAIN' } } })
  expect(await readdir(workspace)).toEqual(['新的 文件.txt'])
  expect(await readFile(join(workspace, '新的 文件.txt'))).toEqual(data)
})

it('cleans staging and preserves the published file when the parent becomes an alias', async () => {
  const { call, workspace } = await boot()
  const original = join(workspace, 'destination')
  const moved = join(workspace, 'moved')
  await mkdir(original)
  await writeFile(join(original, 'keep.txt'), 'existing')
  serve()
  afterLink.mockImplementationOnce(async () => {
    await rename(original, moved)
    await symlink(moved, original, 'junction')
  })
  expect(await call({ url, output: 'destination/result.txt' })).toMatchObject({
    isError: true, error: { info: { code: 'CN_GITHUB_DELIVERY_UNCERTAIN' } },
  })
  expect((await readdir(moved)).toSorted()).toEqual(['keep.txt', 'result.txt'])
  expect(await readFile(join(moved, 'keep.txt'), 'utf8')).toBe('existing')
})

it('preserves a concurrent save that arrives just as a rollback could delete the destination', async () => {
  const { call, changeWorkspace, home, workspace } = await boot()
  const stagedReplacement = join(home, 'editor-save.txt')
  const output = join(workspace, '新的 文件.txt')
  await writeFile(stagedReplacement, 'concurrent save')
  serve()
  afterLink.mockImplementationOnce(changeWorkspace)

  const ready = Promise.withResolvers<undefined>()
  const save = ready.promise.then(() => rename(stagedReplacement, output))
  beforeUnlink.mockImplementationOnce(async () => {
    ready.resolve(undefined)
    await save
  })
  const result = await call().finally(() => { ready.resolve(undefined) })
  await save

  expect(await readFile(output, 'utf8')).toBe('concurrent save')
  expect(result).toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_DELIVERY_UNCERTAIN' } } })
  expect(beforeUnlink).not.toHaveBeenCalled()
})

it('preserves a concurrent replacement instead of reporting it as the verified file', async () => {
  const { call, workspace } = await boot()
  serve()
  afterLink.mockImplementationOnce(async (destination) => {
    await unlink(destination)
    await writeFile(destination, 'replacement')
  })
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_DELIVERY_UNCERTAIN' } } })
  expect(await readdir(workspace)).toEqual(['新的 文件.txt'])
  expect(await readFile(join(workspace, '新的 文件.txt'), 'utf8')).toBe('replacement')
})

it('reports uncertain delivery if the parent moves and the linked file is no longer at its known path', async () => {
  const { call, workspace } = await boot()
  const original = join(workspace, 'destination')
  await mkdir(original)
  serve()
  afterLink.mockImplementationOnce(async () => {
    await rename(original, join(workspace, 'moved'))
    await mkdir(original)
    await writeFile(join(original, 'result.txt'), 'unrelated')
  })
  expect(await call({ url, output: 'destination/result.txt' })).toMatchObject({
    isError: true, error: { info: { code: 'CN_GITHUB_DELIVERY_UNCERTAIN' } },
  })
  expect(await readFile(join(original, 'result.txt'), 'utf8')).toBe('unrelated')
})

it('concurrent calls publish at most one file and clean up their private copies', async () => {
  const { call, workspace } = await boot()
  serve()
  const calls = await Promise.all([call(), call()])
  expect(calls.filter(result => !result.isError)).toHaveLength(1)
  expect(calls.find(result => result.isError)).toMatchObject({ error: { info: { code: 'CN_GITHUB_OUTPUT_EXISTS' } } })
  expect(await readdir(workspace)).toEqual(['新的 文件.txt'])
  expect(await readFile(join(workspace, '新的 文件.txt'))).toEqual(data)
})

it('reads cached diagnostics without traffic and explicitly refreshes the exact official route', async () => {
  const { answer, call } = await boot({ mode: 'danger-full-access' })
  serve()
  const diagnostics = () => call({}, 'cn_doctor')
  expect(await diagnostics()).toMatchObject({ value: { github: [
    { kind: 'raw', route: 'direct', host: 'raw.githubusercontent.com', category: 'no-observation', elapsedMs: null, verification: 'not-checked' },
    { kind: 'snapshot', route: 'direct', host: 'codeload.github.com', category: 'no-observation', elapsedMs: null, verification: 'not-checked' },
    { kind: 'raw', route: 'direct', host: 'raw.githubusercontent.com', category: 'no-observation', elapsedMs: null, verification: 'not-checked' },
    { kind: 'git-read', route: 'direct', host: 'github.com', category: 'unknown', elapsedMs: null, verification: 'not-checked' },
  ] } })
  expect(get).not.toHaveBeenCalled()
  expect(await call({ refresh: url }, 'cn_doctor')).toMatchObject({ isError: false, value: { github: [
    { kind: 'raw', route: 'direct', host: 'raw.githubusercontent.com', category: 'success', verification: 'verified' },
    { kind: 'git-read', route: 'direct', host: 'github.com', category: 'unknown', elapsedMs: null, verification: 'not-checked' },
  ] } })
  expect(await diagnostics()).toMatchObject({ isError: false })
  expect(answer).toHaveBeenCalledOnce()
  expect(get.mock.calls.map(call => String(call[0]))).toEqual([url])
  answer.mockResolvedValue('rejected')
  expect(await call({ refresh: url }, 'cn_doctor')).toMatchObject({
    isError: true, error: { info: { code: 'APPROVAL_REJECTED' } },
  })
  expect(get).toHaveBeenCalledOnce()
})

it('reports a total timeout from an explicit refresh after an earlier verified result', async () => {
  const { call } = await boot({ download: { idleTimeoutMs: 1_000, totalTimeoutMs: 250 } })
  serve()
  expect(await call({ refresh: url }, 'cn_doctor')).toMatchObject({ isError: false })
  serve(data.subarray(0, 3), 'text/plain', false)
  expect(await call({ refresh: url }, 'cn_doctor')).toMatchObject({
    isError: true, error: { info: { code: 'MANAGED_DOWNLOAD_TIMEOUT' } },
  })
  expect(get).toHaveBeenCalledTimes(2)
})

it('reports the rewritten raw URLs independently of the official route and Git availability', async () => {
  const { createTransport, downloadConfig } = await import('../src/transport.ts')
  const { publicDiagnostics, refreshPublic } = await import('../src/probe.ts')
  const { home } = await boot()
  const transport = createTransport(join(home, 'probe'), downloadConfig({}))
  const approved = [
    { kind: 'raw' as const, prefix: 'https://one.example/https/', redirects: [] },
    { kind: 'raw' as const, prefix: 'https://two.example/github/', redirects: [] },
    { kind: 'snapshot' as const, prefix: 'https://three.example/github/', redirects: [] },
  ]
  serve()
  await refreshPublic(transport, record, approved, new AbortController().signal)
  const report = publicDiagnostics(transport, [record], approved)
  expect(report.filter(row => row.kind === 'raw').map(row => row.host)).toEqual([
    'one.example', 'two.example', 'raw.githubusercontent.com',
  ])
  expect(report.find(row => row.kind === 'git-read')?.category).toBe('unknown')
  expect(get.mock.calls.map(call => String(call[0]))).toEqual([
    'https://one.example/https/' + url,
    'https://two.example/github/' + url,
    url,
  ])
})
