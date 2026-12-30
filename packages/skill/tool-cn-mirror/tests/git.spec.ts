/** Public clone approval, real Git isolation, and exclusive workspace delivery. */
import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as Mirror from '../src/index.ts'

const { missingGit, denySpawn, fetchVerified } = vi.hoisted(() => ({
  fetchVerified: vi.fn(), missingGit: vi.fn<(_path: string) => boolean>(), denySpawn: vi.fn(),
}))
vi.mock('../src/transport.ts', async (importOriginal) => {
  const transport = await importOriginal<typeof import('../src/transport.ts')>()
  return { ...transport, createTransport: () => ({ fetchVerified }) }
})
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async realpath(path: string) {
      if (missingGit(path)) throw Object.assign(new Error('No installed Git'), { code: 'ENOENT' })
      return fs.realpath(path)
    },
  }
})

const clt = '/Library/Developer/CommandLineTools/usr/bin/git'
const brew = '/opt/homebrew/bin/git'
const windows = process.platform === 'win32'
const windowsGit = join((process.env.SystemRoot?.slice(0, 2) ?? 'C:') + '\\', 'Program Files', 'Git', 'cmd', 'git.exe')
const git = windows ? windowsGit : clt
const installed = process.platform === 'darwin' || windows
  ? await access(git).then(() => true, () => false)
  : false
const brewGit = process.platform === 'darwin' ? await realpath(brew).catch(() => undefined) : undefined
const tool = 'cn_github_clone'
const url = 'https://github.com/o/r.git'
const known = { owner: 'caiqianzhang', name: 'dsh-cn-mirror', commit: '4685409e619be8894b1c23c900d09bf05a95d887' }
const runFile = promisify(execFile)

afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs() })

async function boot(test: { mode?: SandboxMode; fixture?: boolean; absent?: boolean; rejectAppleVersion?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh nested Git ')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  const publicBare = join(root, 'bare.git')
  await mkdir(workspace)
  await mkdir(home)
  const env = {
    HOME: home, USERPROFILE: home, SYSTEMROOT: process.env.SystemRoot,
    PATH: dirname(git), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'empty'),
  }
  const local = async (cwd: string, ...args: string[]) => (await runFile(git, args, { cwd, env })).stdout.trim()
  let commit = '0'.repeat(40)
  if (test.fixture) {
    await local(workspace, 'init', '--quiet')
    await local(workspace, 'remote', 'add', 'origin', 'https://github.com/parent/parent.git')
    await local(workspace, 'remote', 'set-url', '--push', 'origin', 'ssh://example.test/parent')
    await writeFile(join(workspace, 'tracked.txt'), 'pinned\n')
    await local(workspace, 'add', 'tracked.txt')
    await local(workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Pin')
    commit = await local(workspace, 'rev-parse', 'HEAD')
    await writeFile(join(workspace, 'tracked.txt'), 'tip moved\n')
    await local(workspace, 'add', 'tracked.txt')
    await local(workspace, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '-m', 'Tip')
    await local(root, 'clone', '--quiet', '--bare', '--', workspace, publicBare)
    // The parent itself tries to redirect GitHub. The nested operation has a separate config.
    await local(workspace, 'config', 'url.ssh://example.test/.insteadOf', 'https://github.com/')
  }

  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: 'desktop', dir: home, home, cwd: workspace, patchPath: '', installAnchor: '',
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.provide('deepseekAuthBilling', () => 'account')
  ctx.provide('communityToolTarget', windows ? 'win32-x64' : 'darwin-arm64')
  let workspaceRoot = workspace
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: test.mode ?? 'danger-full-access', workspaceRoot }) })
  await ctx.plugin(LocalFileSystem)
  if (test.mode === 'workspace-write') await ctx.plugin(LocalSandbox, {})
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(ApprovalService)
  if (test.absent) missingGit.mockImplementation(path => [clt, brew, windowsGit].includes(path))
  await ctx.plugin(Mirror, {
    publicFiles: [commit, '1'.repeat(40)].map(pin => ({
      kind: 'snapshot' as const, url: 'https://codeload.github.com/o/r/zip/' + pin, bytes: 50,
      sha256: 'a'.repeat(64), contentTypes: ['application/zip'],
    })),
  })
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('c3-git') })
  session.append('turn/start', { turn: 1 })
  const agent = await scopedAgent(ctx, session)
  const answer = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalOutcome> => 'allowed-once')
  ctx.on('approval/request', answer)
  const subprocess = ctx.subprocess
  const spawnReal = subprocess.spawn.bind(subprocess)
  const spawn = vi.spyOn(subprocess, 'spawn').mockImplementation((spec) => {
    const { argv } = spec
    denySpawn(argv)
    if (test.rejectAppleVersion && argv[0] === clt && argv.at(-1) === '--version') {
      return spawnReal({ ...spec, argv: [clt, '--invalid-test-option'] })
    }
    if (!argv.includes('clone')) return spawnReal(spec)
    expect(argv.at(-2)).toBe(url)
    expect(argv).toContain('--no-checkout')
    expect(spec.cwd).not.toBe(workspace)
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'HTTPS_PROXY']) {
      expect(spec.env?.[key]).toBeUndefined()
    }
    expect(spec.env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    })
    expect(spec.env?.GIT_CONFIG_GLOBAL).toBe(join(spec.cwd, 'empty-config'))
    expect(argv).toContain('core.hooksPath=' + join(spec.cwd, 'empty-config'))
    // Use a test-only exact route to a true local bare repository, with no external network.
    const prefix = ['-c', 'protocol.file.allow=always', '-c', 'url.' + publicBare + '.insteadOf=' + url]
    const afterGit = argv.findIndex(executable => executable === git || executable === brewGit) + 1
    expect(afterGit).toBeGreaterThan(0)
    return spawnReal({ ...spec, argv: [...argv.slice(0, afterGit), ...prefix, ...argv.slice(afterGit)] })
  })
  let callId = 0
  function call(arguments_: object) {
    return executeToolFixture(ctx, {
      callId: brandString<ToolCallId>(String(++callId)), name: tool, arguments: arguments_, agent,
      signal: new AbortController().signal,
    })
  }
  return { answer, call, commit, local, home, spawn, workspace, moveSession: () => { workspaceRoot = home } }
}

it.runIf(installed).each([undefined, '新的 项目'] as const)('checks out the pinned commit inside the parent with destination %s', async (dir) => {
  const { answer, call, commit, local, workspace } = await boot({ fixture: true })
  const parentConfig = join(workspace, '.git', 'config')
  const before = await readFile(parentConfig)
  vi.stubEnv('GIT_DIR', join(workspace, '.git'))
  vi.stubEnv('GIT_WORK_TREE', workspace)
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.worktree')
  vi.stubEnv('GIT_CONFIG_VALUE_0', workspace)
  vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:1')
  const destination = join(workspace, dir ?? 'r')
  expect(await call({ owner: 'o', name: 'r', commit, ...(dir === undefined ? {} : { dir }) }))
    .toMatchObject({ isError: false, value: { dir: destination, commit } })
  expect(answer).toHaveBeenCalledOnce()
  expect(await readFile(parentConfig)).toEqual(before)
  expect(await local(destination, 'remote', 'get-url', 'origin')).toBe(url)
  expect(await local(destination, 'remote', 'get-url', '--push', 'origin')).toBe(url)
  expect(await local(destination, 'rev-parse', 'HEAD')).toBe(commit)
  expect(await local(destination, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
  expect(await readFile(join(destination, 'tracked.txt'), 'utf8')).toBe('pinned\n')
  expect(await readdir(workspace)).toEqual(['.git', dir ?? 'r', 'tracked.txt'].sort((a, b) => a < b ? -1 : 1))
})

it.runIf(installed).each([false, true])('rejects a missing pin before checkout, with concurrent file %s', async (concurrent) => {
  const { call, spawn, workspace } = await boot({ fixture: true })
  let checkout = ''
  denySpawn.mockImplementation((argv: readonly string[]) => {
    if (argv.includes('clone')) checkout = argv.at(-1)!
    if (concurrent && argv.includes('rev-parse')) writeFileSync(join(checkout, 'user-file.txt'), 'concurrent save')
  })
  expect(await call({ owner: 'o', name: 'r', commit: '1'.repeat(40) }))
    .toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_COMMIT_UNAVAILABLE' } } })
  expect(spawn.mock.calls.some(([spec]) => spec.argv.includes('checkout'))).toBe(false)
  if (concurrent) expect(await readFile(join(checkout, 'user-file.txt'), 'utf8')).toBe('concurrent save')
  expect(await readdir(dirname(checkout))).toEqual([basename(checkout)])
  expect(await readdir(workspace)).toEqual([basename(dirname(checkout)), '.git', 'tracked.txt'].sort())
})

it.runIf(process.platform === 'darwin' && installed)('clones through the real workspace-write Seatbelt runner', async () => {
  const { call, commit, spawn, workspace } = await boot({ fixture: true, mode: 'workspace-write' })
  expect(await call({ owner: 'o', name: 'r', commit }))
    .toMatchObject({ isError: false, value: { dir: join(workspace, 'r'), commit } })
  expect(spawn.mock.calls.every(([spec]) => spec.argv[0] === 'sandbox-exec')).toBe(true)
})

it.runIf(installed)('keeps an empty directory that appears while cloning', async () => {
  const { call, commit, workspace } = await boot({ fixture: true })
  const destination = join(workspace, 'r')
  let identity = 0n
  denySpawn.mockImplementation((argv: readonly string[]) => {
    if (argv.includes('checkout')) {
      mkdirSync(destination)
      identity = lstatSync(destination, { bigint: true }).ino
    }
  })
  expect(await call({ owner: 'o', name: 'r', commit }))
    .toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_OUTPUT_EXISTS' } } })
  expect(await lstat(destination, { bigint: true })).toMatchObject({ ino: identity })
})

it.runIf(installed).each(['r', 'control'])('keeps a concurrent file in the temporary area for %s', async (area) => {
  const { call, commit, spawn, workspace } = await boot({ fixture: true })
  let concurrent = ''
  denySpawn.mockImplementation((argv: readonly string[]) => {
    if (!argv.includes('clone')) return
    const stage = dirname(argv.at(-1)!)
    concurrent = join(area === 'r' ? stage : join(stage, 'control'), 'user-file.txt')
    writeFileSync(concurrent, 'concurrent save')
  })
  const result = await call({ owner: 'o', name: 'r', commit })
  if (area === 'r') expect(result).toMatchObject({ isError: false, value: { dir: join(workspace, 'r'), commit } })
  else {
    expect(result).toMatchObject({ isError: true, error: { info: { code: 'CN_GITHUB_WORKSPACE_CHANGED' } } })
    expect(spawn.mock.calls.some(([spec]) => spec.argv.includes('checkout'))).toBe(false)
  }
  expect(await readFile(concurrent, 'utf8')).toBe('concurrent save')
})

it.runIf(installed && brewGit !== undefined)('tries trusted Homebrew Git when the Apple Git version check fails', async () => {
  const { call, commit, spawn, workspace } = await boot({ fixture: true, rejectAppleVersion: true })
  expect(await call({ owner: 'o', name: 'r', commit }))
    .toMatchObject({ isError: false, value: { dir: join(workspace, 'r'), commit } })
  expect(spawn.mock.calls.filter(([spec]) => spec.argv.at(-1) === '--version').map(([spec]) => spec.argv[0])).toEqual([clt, brewGit])
})

it.each(['private', 'read-only', 'denied', 'outside', 'workspace-switch'])('stops %s before launching Git', async (reason) => {
  const { answer, call, moveSession, spawn, workspace } = await boot({ mode: reason === 'read-only' ? 'read-only' : 'danger-full-access' })
  const expected = {
    private: 'CN_GITHUB_REPO_UNPINNED', 'read-only': 'MANAGED_TOOL_READ_ONLY', denied: 'APPROVAL_REJECTED',
    outside: 'CN_GITHUB_PATH_INVALID', 'workspace-switch': 'MANAGED_TOOL_NOT_APPROVED',
  }[reason]
  if (reason === 'denied') answer.mockResolvedValueOnce('rejected')
  if (reason === 'workspace-switch') answer.mockImplementationOnce(async () => { moveSession(); return 'allowed-once' })
  const args = reason === 'private' ? { ...known, name: 'private' } : known
  expect(await call(reason === 'outside' ? { ...args, dir: '../outside' } : args))
    .toMatchObject({ isError: true, error: { info: { code: expected } } })
  expect(spawn).not.toHaveBeenCalled()
  expect(await readdir(workspace)).toEqual([])
})

it('offers the pinned snapshot only after authorized Git preparation exhausts the sources', async () => {
  fetchVerified.mockRejectedValueOnce(new HarnessError('Offline', 'MANAGED_DOWNLOAD_UNAVAILABLE'))
  vi.stubEnv('PATH', '/usr/bin')
  const { answer, call, workspace, spawn } = await boot({ absent: true })
  const result = await call(known)
  expect(result).toMatchObject({ isError: true, error: { info: { code: 'GIT_UNAVAILABLE' } } })
  expect(fetchVerified).toHaveBeenCalledOnce()
  expect(fetchVerified.mock.calls[0]?.[0]).toMatchObject({ scope: { tool: 'git' }, orderedSources: true })
  expect(result.error?.message).toContain('Source snapshot, no Git history')
  expect(answer).toHaveBeenCalledOnce()
  expect(spawn).not.toHaveBeenCalled()
  expect(await readdir(workspace)).toEqual([])
})
