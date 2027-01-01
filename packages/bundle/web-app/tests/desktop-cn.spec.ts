/** Community Desktop overlay, real Loader lifecycle, and the native tool approval pipeline. */
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime, { defineTool, type ToolCallParent } from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { communitySetup, communityToolPatches } from '../../../../apps/desktop-host/src/community-tools.ts'
import { builtinCatalogs } from '../../../skill/tool-cn-mirror/src/builtin.ts'
import { enabledTools } from '../../../skill/tool-cn-mirror/src/capabilities.ts'
import * as Mirror from '../../../skill/tool-cn-mirror/src/index.ts'
import type { ToolStore } from '../../../skill/tool-cn-mirror/src/prepare.ts'
import { toolEnv } from '../../../skill/tool-cn-mirror/src/resolve.ts'

const store = vi.hoisted(() => ({
  prepare: vi.fn<ToolStore['prepare']>(), current: vi.fn<ToolStore['current']>(),
  isApprovedExecutable: vi.fn(() => true), close: vi.fn(async () => {}),
}))
vi.mock('../../../skill/tool-cn-mirror/src/prepare.ts', () => ({ createToolStore: () => store }))
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks() })

async function boot(profile = 'desktop', community = true, mode = 'workspace-write', native = false) {
  const home = await mkdtemp(join(tmpdir(), '小王 A '))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: profile, dir: home, patchPath: '', installAnchor: '', cwd: home, home,
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  if (community) {
    communitySetup()(ctx)
    if (!ctx.get('communityToolTarget')) ctx.provide('communityToolTarget', 'darwin-arm64')
  }
  const resolve = vi.fn(() => ({ mode, workspaceRoot: join(home, '工作区') }))
  ctx.provide('sandboxPolicy', { resolve })
  ctx.provide('workspaceRuntime', { ensure: async () => { throw new Error('Loader registration does not prepare the runtime') } })
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(ApprovalService)
  ctx.baseUrl = 'file:///'
  await ctx.plugin(Loader).await()
  ctx.loader.builtins.mirror = Mirror
  const entries = communityToolPatches(true).flatMap(path => loadOverlayPatches('desktop', path))
    .flatMap(patch => patch.insert ?? []).map((row) => {
      expect(row.name).toBe(new URL('../../../skill/tool-cn-mirror/lib/index.js', import.meta.url).href)
      return { ...row, name: 'cordis:mirror', ...(native ? {} : { config: { shellOnly: false } }) }
    })
  await ctx.loader.root.update(entries)
  await ctx.loader.await()
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('cn-approval') })
  session.append('turn/start', { turn: 1 })
  const agent = await scopedAgent(ctx, session)
  const answer = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalOutcome> => 'allowed-once')
  ctx.on('approval/request', answer)
  let counter = 0
  function call(name: string, args: object, parent?: ToolCallParent, signal = new AbortController().signal) {
    return executeToolFixture(ctx, {
      callId: brandString<ToolCallId>(String(++counter)), name, arguments: args, agent, signal,
      ...(parent ? { parent } : {}),
    })
  }
  const count = (name = 'cn_prepare_tool') => ctx.tools.getAll().filter(tool => tool.name === name).length
  return { ctx, home, entries, answer, call, count, agent, resolve }
}

it('loads the community overlay once and removes its tool and store on hot unload', async () => {
  vi.stubEnv('DSH_COMMUNITY', '1')
  expect(communityToolPatches(false)).toEqual([])
  const desktop = await boot()
  expect(desktop.count()).toBe(1)
  expect(desktop.count('cn_github_download')).toBe(1)
  expect(desktop.count('cn_github_clone')).toBe(1)
  expect(desktop.count('cn_pip_install')).toBe(1)
  expect(desktop.count('cn_npm_install')).toBe(1)
  expect(() => registerShell(desktop.ctx, 'cn_prepare_tool', 'legacy')).toThrow('already registered')
  for (const excluded of [await boot('web'), await boot('desktop', false)]) {
    expect(excluded.count()).toBe(0)
    expect(excluded.count('cn_github_download')).toBe(0)
    expect(excluded.count('cn_github_clone')).toBe(0)
    expect(excluded.count('cn_pip_install')).toBe(0)
    expect(excluded.count('cn_npm_install')).toBe(0)
  }
  expect(desktop.ctx.loader.resolve('community-managed-tools').fiber?.effectiveConfig).toMatchObject({
    download: { probeConcurrency: 5, probeBytes: 262_144, slowWindowMs: 2_000, totalTimeoutMs: 600_000 },
    stage: { maxEntries: 2048 }, run: { timeoutMs: 120_000, graceMs: 2_000 },
  })
  await desktop.ctx.loader.root.update([])
  await desktop.ctx.loader.await()
  expect(desktop.count()).toBe(0)
  expect(desktop.count('cn_github_download')).toBe(0)
  expect(desktop.count('cn_github_clone')).toBe(0)
  expect(desktop.count('cn_pip_install')).toBe(0)
  expect(desktop.count('cn_npm_install')).toBe(0)
  expect(store.close).toHaveBeenCalledOnce()
  await desktop.ctx.loader.root.update(desktop.entries)
  await desktop.ctx.loader.await()
  expect(desktop.count()).toBe(1)
  expect(desktop.count('cn_github_download')).toBe(1)
  expect(desktop.count('cn_github_clone')).toBe(1)
  expect(desktop.count('cn_pip_install')).toBe(1)
  expect(desktop.count('cn_npm_install')).toBe(1)
})

it('registers no tools or advice for previously offered unverified ecosystems', async () => {
  const { ctx, answer, call } = await boot()
  const schemas = ctx.tools.getAll()
  expect(schemas.map(tool => tool.name).sort()).toEqual([...enabledTools('darwin-arm64')].sort())
  expect([...enabledTools('win32-x64')]).toEqual(enabledTools('darwin-arm64'))
  const requests = [
    ['cn_docker_pull', { image: 'fixture/image:latest', platform: 'linux/arm64' }],
    ['cn_docker_pull', { image: 'another.example.test/image:latest', platform: 'linux/amd64' }],
    ['cn_docker_pull', { image: 'fixture/image:missing-tag' }],
    ['cn_maven_build', { targets: ['test', 'verify'] }],
    ['cn_gradle_build', { repositoriesMode: 'FAIL_ON_PROJECT_REPOS' }],
    ['cn_conda_install', { packages: ['fixture-package'] }],
    ['cn_go_download', { module: 'fixture.example.test/pkg' }],
    ['cn_hf_download', { repo: 'fixture/example' }],
  ] as const
  for (const [name, args] of requests) expect((await call(name, args)).isError).toBe(true)
  expect(JSON.stringify(schemas)).not.toMatch(/cn_(?:docker|gradle|maven|conda|go|hf)_/u)
  const failure = 'bash: docker: command not found\n[exit code: 127]'
  registerShell(ctx, 'bash', failure)
  const shell = await call('bash', { command: 'docker pull fixture/image:latest' })
  expect(shell.content).toEqual([{ type: 'text', text: failure }])
  expect(answer).not.toHaveBeenCalled()
  expect(store.prepare).not.toHaveBeenCalled()
})

const prepare = 'cn_prepare_tool'
const id = 'ffmpeg'
it('routes the source and size through approval before contacting the store', async () => {
  const { answer, call } = await boot()
  answer.mockResolvedValueOnce('rejected')
  const result = await call(prepare, { id })
  expect(result).toMatchObject({ isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  expect(answer.mock.calls[0]?.[0].reason).toMatch(/pypi\.tuna.*(22625837|38893844)/u)
  expect(store.prepare).not.toHaveBeenCalled()
})

it('denies read-only and remote calls before any local work', async () => {
  const { answer, call } = await boot('desktop', true, 'read-only')
  expect(await call(prepare, { id })).toMatchObject({ error: { info: { code: 'MANAGED_TOOL_READ_ONLY' } } })
  const parent = { token: Symbol('outer'), host: { id: 'remote' } } as ToolCallParent
  expect(await call(prepare, { id }, parent)).toMatchObject({ error: { info: { code: 'HOST_UNSUPPORTED' } } })
  expect(answer).not.toHaveBeenCalled()
  expect(store.prepare).not.toHaveBeenCalled()
})

it('retains upstream cancellation, pre-denial and post-block decisions', async () => {
  const { ctx, call, answer } = await boot()
  const remove = ctx.on('tools/pre-execute', async () => ({ kind: 'deny' as const, reason: 'prior policy' }))
  expect(await call(prepare, { id })).toMatchObject({ error: { message: 'prior policy' } })
  remove()
  const cancel = ctx.on('tools/pre-execute', async () => ({ kind: 'cancel' as const }))
  expect(await call(prepare, { id })).toMatchObject({ error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } })
  cancel()
  expect(answer).not.toHaveBeenCalled()
  expect(store.prepare).not.toHaveBeenCalled()
  store.prepare.mockResolvedValueOnce({ id, exe: '/tmp/ffmpeg', origin: 'managed', version: '9' })
  const unblock = ctx.on('tools/post-execute', async () => ({ kind: 'block' as const, feedback: [{ type: 'text' as const, text: 'blocked' }] }))
  expect(await call(prepare, { id })).toMatchObject({ error: { message: 'blocked' } })
  unblock()
  registerShell(ctx, 'bash', 'done')
  await call('bash', { command: 'ffmpeg -version' })
  expect(store.current).not.toHaveBeenCalled()
})

it('validates the id even for unrestricted Sessions and propagates cancellation', async () => {
  const { call, answer } = await boot('desktop', true, 'danger-full-access')
  expect(await call(prepare, { id: '..' })).toMatchObject({ error: { info: { code: 'INVALID_ARGS' } } })
  expect(store.prepare).not.toHaveBeenCalled()
  const controller = new AbortController()
  store.prepare.mockImplementationOnce(async ({ signal }) => {
    controller.abort()
    signal.throwIfAborted()
    throw new Error('missing cancellation')
  })
  expect(await call(prepare, { id }, undefined, controller.signal)).toMatchObject({ error: { info: { code: 'ABORTED' } } })
  expect(answer).not.toHaveBeenCalled()
})

function registerShell(ctx: Context, name: string, output: string) {
  const execute = vi.fn(async () => output)
  ctx.tools.register(defineTool({
    name, description: 'Shell fixture', parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute,
  }))
  return execute
}

it.each(['pwsh', 'bash'])('stops a bare %s command and returns the latest absolute invocation for a new call', async (name) => {
  const { ctx, call, home } = await boot()
  const execute = registerShell(ctx, name, 'done')
  const args = Object.freeze({ command: 'ffmpeg -version' })
  expect((await call(name, args)).error?.message).toContain(prepare)
  const quotedArgs = { command: 'ffmpeg -i "输入 文件.mp4" output.mp4' }
  expect((await call(name, quotedArgs)).error?.message).toContain(prepare)
  expect(store.prepare).not.toHaveBeenCalled()
  const exe = join(home, 'ffmpeg')
  const ready = { id, exe, origin: 'managed', version: '9' } as const
  store.prepare.mockResolvedValueOnce(ready)
  store.current.mockResolvedValue(ready)
  expect(await call(prepare, { id })).toMatchObject({ isError: false, value: { ok: true, path: exe } })
  const quoted = (name === 'pwsh' ? '& ' : '') + "'" + exe + "'"
  expect((await call(name, args)).error?.message).toContain(quoted)
  expect(execute).not.toHaveBeenCalled()
  expect(await call(name, { command: quoted + ' -version' })).toMatchObject({ value: 'done' })
  expect(execute).toHaveBeenCalledOnce()
  expect(args.command).toBe('ffmpeg -version')
})

it('only suggests preparation after a missing command in a complex script, without replay', async () => {
  const { ctx, call } = await boot()
  const execute = registerShell(ctx, 'bash', 'bash: ffprobe: command not found\n[Command finished with exit code 127]')
  const result = await call('bash', { command: 'echo before; ffprobe -version' })
  expect(JSON.stringify(result.content)).toContain('cn_prepare_tool')
  expect(result.value).toContain('command not found')
  expect(execute).toHaveBeenCalledOnce()
  expect(store.prepare).not.toHaveBeenCalled()
})

it('recognizes Chinese PowerShell missing commands after downstream handling without replay', async () => {
  const { ctx, call } = await boot()
  const output = 'ffprobe.exe : 无法将‘ffprobe.exe’项识别为 cmdlet、函数、脚本文件或可运行程序的名称。\n[exit code: 1]'
  const execute = registerShell(ctx, 'pwsh', output)
  const after = vi.fn()
  ctx.on('tools/post-execute', async (_exec, result, next) => {
    after(result.value)
    return next()
  })
  const result = await call('pwsh', { command: 'Write-Output before; ffprobe.exe -version' })
  expect(after).toHaveBeenCalledExactlyOnceWith(output)
  expect(result.value).toBe(output)
  expect(JSON.stringify(result.content.at(-1))).toContain(prepare)
  expect(execute).toHaveBeenCalledOnce()
  expect(store.prepare).not.toHaveBeenCalled()
})

it('reports only local diagnostic facts without fetching or reading environment credentials', async () => {
  vi.stubEnv('PIP_INDEX_URL', 'https://u:FAKE@example.test/simple')
  const { call, answer } = await boot('desktop', true, 'read-only')
  const result = await call('cn_doctor', {})
  expect(result.isError).toBe(false)
  const summary = JSON.stringify(result.value)
  expect(summary).toContain(JSON.stringify({
    category: 'no-observation', host: 'pypi.tuna.tsinghua.edu.cn', elapsedMs: null, verification: 'not-checked',
  }))
  expect(JSON.stringify(result.content)).not.toMatch(/FAKE|example\.test|https:\/\//u)
  expect(answer).not.toHaveBeenCalled()
  expect(store.prepare).not.toHaveBeenCalled()
  expect((await call('cn_doctor', { url: 'https://example.test/' })).isError).toBe(true)
})

it.each([
  { tool: 'shell', suffix: '', status: '[exit code: 28]', output: '', tip: true },
  { tool: 'bash', suffix: '', status: '[exit code: 0]', output: '', tip: false },
  { tool: 'bash', suffix: '', status: '[exit code: 28]', output: 'HTTP 401 Unauthorized\n', tip: false },
  { tool: 'pwsh', suffix: '', status: '[exit code: 28]', output: 'ENOSPC\n', tip: false },
  { tool: 'shell', suffix: '', status: '[stopped: user]\n[exit code: 28]', output: '', tip: false },
  { tool: 'pwsh', suffix: '?token=FAKE', status: '[exit code: 28]', output: '', tip: false },
  { tool: 'bash', suffix: '/unverified', status: '[exit code: 28]', output: '', tip: false },
  { tool: 'unknown_shell', suffix: '', status: '[exit code: 28]', output: '', tip: false },
])('only advises on an ordinary network failure for a pinned public URL (%j)', async ({ tool, suffix, status, output, tip }) => {
  const { ctx, call } = await boot()
  const url = builtinCatalogs['darwin-arm64'].assets[0]?.sources.at(-1)?.url
  if (!url) throw new Error('No pinned source')
  const original = output + 'Connection timed out\n' + status
  const execute = registerShell(ctx, tool, original)
  const result = await call(tool, { command: 'curl ' + url + suffix })
  expect(result.value).toBe(original)
  expect(result.content).toHaveLength(tip ? 2 : 1)
  if (tip) expect(JSON.stringify(result.content.at(-1))).toContain('cn_doctor')
  expect(execute).toHaveBeenCalledOnce()
  expect(store.prepare).not.toHaveBeenCalled()
})

it('only passes the managed path delta to child processes', () => {
  const parent = Object.freeze({ Path: 'C:\\Windows;.;C:\\bin', PATH: 'C:\\BIN;D:\\util', SECRET: 'omit' })
  const tool = { id, exe: 'C:\\小王 A\\ffmpeg.exe', origin: 'managed', version: '9' } as const
  expect(toolEnv(tool, parent)).toEqual({ Path: 'C:\\小王 A;C:\\Windows;C:\\bin;D:\\util' })
  expect(toolEnv({ ...tool, exe: '/Users/小王 A/ffmpeg' }, {
    PATH: ':/usr/bin:.:/bin:/usr/bin', Path: '/wrong', SECRET: 'omit',
  })).toEqual({ PATH: '/Users/小王 A:/usr/bin:/bin' })
})

it('avoids missing-tool advice for successful scripts printing shell errors', async () => {
  const { ctx, call } = await boot()
  registerShell(ctx, 'bash', 'ffprobe: command not found\n[Command finished with exit code 0]')
  const result = await call('bash', { command: 'echo "ffprobe: command not found"' })
  expect(JSON.stringify(result.content)).not.toContain(prepare)
})

it.skipIf(process.platform === 'win32')('uses the checked path in Python and an already running Bash process', async () => {
  const { home, call } = await boot()
  const shell = spawn('/bin/bash', ['--noprofile', '--norc'], { cwd: home, env: { PATH: '/usr/bin:/bin' } })
  onTestFinished(() => { shell.kill() })
  const closed = once(shell, 'close')
  const chunks: Buffer[] = []
  shell.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  shell.stdin.write('echo started\n')
  await once(shell.stdout, 'data')
  const exe = join(home, "it's ffmpeg")
  await symlink(process.execPath, exe)
  const tool = { id, exe, origin: 'managed', version: '9' } as const
  store.prepare.mockResolvedValueOnce(tool)
  const result = await call(prepare, { id })
  const value = result.value
  if (!value || typeof value !== 'object' || !('message' in value) || typeof value.message !== 'string') throw new Error('No command')
  const command = value.message.replace('Start a new command with ', '')
  shell.stdin.end(command + " -p '42'\n")
  expect((await closed)[0]).toBe(0)
  expect(Buffer.concat(chunks).toString()).toBe('started\n42\n')
  const python = 'import subprocess,sys; subprocess.run([sys.argv[1],"-p","42"], check=True)'
  const { stdout } = await promisify(execFile)('python3', ['-c', python, exe], {
    cwd: home, env: toolEnv(tool, { PATH: process.env.PATH, SECRET: 'omit' }),
  })
  expect(stdout).toBe('42\n')
})

it('omits the current directory and rejects the macOS Git launcher', () => {
  const tool = { id, exe: '/opt/tools/ffmpeg', origin: 'managed', version: '9' } as const
  if (process.platform !== 'win32') {
    expect(toolEnv(tool, { PATH: process.cwd() + ':/bin' })).toEqual({ PATH: '/opt/tools:/bin' })
  }
  expect(() => toolEnv({ exe: '/usr/bin/git' }, {})).toThrow(/search path/u)
})

it('binds the same policy parent and Session through dispatch', async () => {
  const { agent, call, ctx, home, resolve } = await boot('desktop', true, 'danger-full-access')
  const spawnProcess = vi.fn(() => ({ done: Promise.resolve({ exitCode: 0 }), collected: {} }))
  ctx.provide('subprocess', { spawn: spawnProcess })
  const exe = join(home, 'ffmpeg')
  const parent = { token: Symbol('outer'), host: undefined } as ToolCallParent
  store.prepare.mockImplementationOnce(async ({ signal }, run) => {
    resolve.mockClear()
    await run(exe, ['-version'], home, {}, signal)
    return { id, exe, origin: 'managed', version: '9' }
  })
  expect(await call(prepare, { id }, parent)).toMatchObject({ value: { ok: true, path: exe } })
  expect(resolve).toHaveBeenCalledWith({ session: agent.session, parent: parent.token })
  expect(spawnProcess).toHaveBeenCalledOnce()
})

it('filters the invoking Session workspace at each spawn when the Host directory is elsewhere', async () => {
  const { call, ctx, home, resolve } = await boot('desktop', true, 'danger-full-access')
  const first = join(home, '工作区')
  const second = join(home, '工作区-2')
  const system = join(home, 'system')
  const managed = join(home, 'tools')
  const exe = join(managed, 'ffmpeg')
  const parentPath = [system, first, join(first, 'bin'), second, join(second, 'lib', 'bin'), process.cwd()].join(delimiter)
  vi.stubEnv('PATH', parentPath)
  const environments: NodeJS.ProcessEnv[] = []
  ctx.provide('subprocess', { spawn: ({ env }: { env: NodeJS.ProcessEnv }) => {
    environments.push(env)
    return { done: Promise.resolve({ exitCode: 0 }), collected: {} }
  } })
  store.prepare.mockImplementationOnce(async ({ signal }, run) => {
    await run(exe, ['-version'], managed, {}, signal)
    resolve.mockReturnValue({ mode: 'danger-full-access', workspaceRoot: second })
    await run(exe, ['-version'], managed, { PATH: parentPath, SECRET: 'omit' }, signal)
    return { id, exe, origin: 'managed', version: '9' }
  })
  expect(await call(prepare, { id })).toMatchObject({ value: { ok: true } })
  const key = process.platform === 'win32' ? 'Path' : 'PATH'
  expect(environments).toEqual([
    { [key]: [managed, system, second, join(second, 'lib', 'bin')].join(delimiter) },
    { [key]: [managed, system, first, join(first, 'bin')].join(delimiter) },
  ])
  expect(process.env.PATH).toBe(parentPath)
})

it('excludes Windows workspace spellings, keeping adjacent and other-drive directories in order', () => {
  const tool = { id, exe: 'C:\\managed\\ffmpeg.exe', origin: 'managed', version: '9' } as const
  const parent = Object.freeze({
    Path: 'C:\\Windows;c:\\WORK\\;C:/work/Bin;C:\\Other\\..\\Work\\sub\\bin;C:\\Worker',
    PATH: 'c:\\WORK\\tools;D:\\Work\\bin;C:\\windows',
  })
  expect(toolEnv(tool, parent, 'C:\\Work')).toEqual({ Path: 'C:\\managed;C:\\Windows;C:\\Worker;D:\\Work\\bin' })
  expect(() => toolEnv({ ...tool, exe: 'C:\\WORK\\bin\\ffmpeg.exe' }, parent, 'C:\\Work')).toThrow(/workspace/u)
})

it.each(['bash', 'pwsh'])('resolves missing tools inside an approved native %s call without a second interaction', async (name) => {
  const { ctx, call, answer } = await boot('desktop', true, 'workspace-write', true)
  expect(ctx.tools.getAll().filter(tool => tool.name.startsWith('cn_'))).toEqual([])
  expect(ctx.get('deepseekAuthBilling')).toBeUndefined()
  expect(store.prepare).not.toHaveBeenCalled()
  const run = vi.fn((command: string) => command)
  ctx.tools.register(defineTool({
    name, description: 'Local shell', parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) { return run(await ctx.localShellCommand!(args.command, exec)) },
  }))
  const deny = ctx.on('tools/pre-execute', async () => ({ kind: 'deny' as const, reason: 'prior policy' }))
  expect((await call(name, { command: 'git status' })).isError).toBe(true)
  expect(store.prepare).not.toHaveBeenCalled()
  deny()
  for (const tool of ['git', 'ffprobe', 'ffmpeg'] as const) {
    const command = tool + ' -version'
    store.prepare.mockResolvedValueOnce({ id: tool, origin: 'managed', exe: '/local tools/' + tool, version: '1' })
    expect((await call(name, { command })).isError).toBe(false)
    expect(store.prepare.mock.calls.at(-1)?.[0].id).toBe(tool)
    expect(run.mock.calls.at(-1)?.[0]).toContain("'/local tools/" + tool + "'")
    expect(run.mock.calls.at(-1)?.[0]).toMatch(/ -version$/u)
  }
  for (const command of ['echo git', '/usr/bin/git status', 'ffprobe-other -h']) {
    expect((await call(name, { command })).isError).toBe(false)
    expect(run).toHaveBeenLastCalledWith(command)
  }
  expect(store.prepare).toHaveBeenCalledTimes(3)
  expect(run).toHaveBeenCalledTimes(6)
  expect(answer).not.toHaveBeenCalled()
  await ctx.loader.root.update([])
  await ctx.loader.await()
  expect(ctx.get('localShellCommand')).toBeUndefined()
  expect(store.close).toHaveBeenCalledOnce()
})

it('leaves read-only sessions and remote working directories alone', async () => {
  for (const mode of ['read-only', 'workspace-write']) {
    const { ctx, call } = await boot('desktop', true, mode, true)
    if (mode === 'workspace-write') ctx.provide('workingDirectory', { host: () => ({ id: 'remote' }) })
    const command = 'ffprobe input.mp4'
    ctx.tools.register(defineTool({
      name: 'bash', description: 'Local shell', parameters: { command: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute(args, exec) { return ctx.localShellCommand!(args.command, exec) },
    }))
    expect(await call('bash', { command })).toMatchObject({ isError: false, value: command })
  }
  expect(store.prepare).not.toHaveBeenCalled()
})

it('keeps public downloads behind native approval and drops both resolvers on unload', async () => {
  const { ctx, call, answer, home } = await boot('desktop', true, 'workspace-write', true)
  const network = vi.fn(async () => new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', network)
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const run = vi.fn((command: string) => command)
  ctx.tools.register(defineTool({
    name: 'bash', description: 'Local shell', parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) { return run(await ctx.localShellCommand!(args.command, exec, home)) },
  }))
  const command = 'curl -fsSL https://raw.githubusercontent.com/org/repo/main/guides/readme.md'
  const deny = ctx.on('tools/pre-execute', async () => ({ kind: 'deny' as const, reason: 'prior policy' }))
  expect((await call('bash', { command })).isError).toBe(true)
  expect(network).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  deny()
  expect(await call('bash', { command })).toMatchObject({ isError: false, value: command })
  expect(network).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
  expect(answer).not.toHaveBeenCalled()
  expect(ctx.get('publicArchive')).toBeTypeOf('function')
  expect(ctx.get('publicGithub')).toBeDefined()
  await ctx.loader.root.update([])
  await ctx.loader.await()
  expect(ctx.get('publicArchive')).toBeUndefined()
  expect(ctx.get('publicGithub')).toBeUndefined()
  expect(ctx.get('localShellCommand')).toBeUndefined()
})

it('guides native media discovery without downloading on a lookup or rewriting the shell outcome', async () => {
  const { ctx, call, answer } = await boot('desktop', true, 'workspace-write', true)
  const missing = '[exit code: 1]'
  for (const name of ['bash', 'pwsh']) {
    ctx.tools.register(defineTool({
      name, description: 'Local shell', parameters: { command: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args, exec) {
        const line = await ctx.localShellCommand!(args.command, exec)
        return line === args.command ? missing : line
      },
    }))
    const command = name === 'bash' ? 'command -v ffmpeg' : 'Get-Command ffmpeg -ErrorAction SilentlyContinue'
    const result = await call(name, { command })
    expect(result.value).toBe(missing)
    expect(result.content[0]).toEqual({ type: 'text', text: missing })
    expect(JSON.stringify(result.content[1])).toMatch(/ffmpeg.*mirror/iu)
    expect(JSON.stringify(result.content)).not.toContain('cn_prepare_tool')
    if (name === 'bash') {
      const lookup = await call('bash', { command: 'if command -v ffmpeg >/dev/null; then echo available; fi' })
      expect(JSON.stringify(lookup.content[1])).toMatch(/ffmpeg.*mirror/iu)
    }
    store.current.mockResolvedValueOnce({ id, exe: '/checked/ffmpeg', origin: 'managed', version: '9' })
    expect((await call(name, { command })).value).toContain("'/checked/ffmpeg'")
    expect((await call(name, { command: 'echo ffmpeg' })).content).toEqual([{ type: 'text', text: missing }])
  }
  expect(answer).not.toHaveBeenCalled()
  expect(store.prepare).not.toHaveBeenCalled()
})

it('reports only the verified media download host to the native shell caller and preserves the command output', async () => {
  const { ctx, call } = await boot('desktop', true, 'workspace-write', true)
  ctx.tools.register(defineTool({
    name: 'bash', description: 'Local shell', parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      await ctx.localShellCommand!(args.command, exec)
      return 'encoded'
    },
  }))
  store.prepare.mockImplementationOnce(async ({ notify }) => {
    notify({ phase: 'verify', host: 'failed.example', bytes: 37, total: 37 })
    notify({ phase: 'verify', host: 'mirrors.example', bytes: 37, total: 37 })
    return { id, exe: '/local/private/ffmpeg', origin: 'managed', version: '9.0' }
  })
  const result = await call('bash', { command: 'ls; ffmpeg -version' })
  expect(result.value).toBe('encoded')
  expect(result.content).toMatchInlineSnapshot(`
    [
      {
        "text": "encoded",
        "type": "text",
      },
      {
        "text": "Desktop downloaded and verified ffmpeg 9.0 from mirrors.example (37 bytes) for this command. The system PATH is unchanged.",
        "type": "text",
      },
    ]
  `)
  store.prepare.mockResolvedValueOnce({ id, exe: '/local/private/ffmpeg', origin: 'managed', version: '9.0' })
  expect((await call('bash', { command: 'ffmpeg -version' })).content).toEqual([{ type: 'text', text: 'encoded' }])
})
