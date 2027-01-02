/** Public Node lock validation and the real Session approval and offline installation paths. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'

import { appendFileSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { c } from 'tar'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUnpublishedSession, MemorySessionDataService, scopedAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import type { WorkspaceDependencies } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { COVERAGE_TEST_TIMEOUT_ENV, coverageTestTimeoutOptions } from '../../../../scripts/coverage-partitions.ts'
import * as Mirror from '../src/index.ts'
import type { NpmFile } from '../src/types.ts'
import type { Transport } from '../src/transport.ts'

const { fetchVerified, beforeCopy } = vi.hoisted(() => ({
  fetchVerified: vi.fn<Transport['fetchVerified']>(),
  beforeCopy: vi.fn<(operation: 'mkdir' | 'writeFile', path: string) => Promise<void>>(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async mkdir(path: string, options?: import('node:fs').MakeDirectoryOptions) {
      await beforeCopy('mkdir', path)
      return fs.mkdir(path, options)
    },
    async writeFile(path: string, content: string | Uint8Array, options?: import('node:fs').WriteFileOptions) {
      await beforeCopy('writeFile', path)
      return fs.writeFile(path, content, options)
    },
  }
})
vi.mock('../src/transport.ts', async (importOriginal) => {
  const transport = await importOriginal<typeof import('../src/transport.ts')>()
  return { ...transport, createTransport: () => ({ fetchVerified }) }
})
afterEach(() => { fetchVerified.mockReset(); beforeCopy.mockReset(); vi.unstubAllEnvs() })

const pin = 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng=='
const pkg = '{"private":true,"dependencies":{"is-number":"7.0.0"}}\n'
const lock = `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .:
    dependencies:
      is-number:
        specifier: 7.0.0
        version: 7.0.0
packages:
  is-number@7.0.0:
    resolution: {integrity: ${pin}}
snapshots:
  is-number@7.0.0: {}
`

async function boot(input = lock, mode: SandboxMode = 'danger-full-access', options: {
  runtime?: WorkspaceDependencies
  pins?: NpmFile[]
  manifest?: string
  sessionTemp?: boolean
  afterProcess?: (argv: readonly string[], cwd: string) => void
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh Node ')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  await mkdir(workspace)
  await mkdir(home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('XDG_CONFIG_HOME', home)
  vi.stubEnv('LOCALAPPDATA', home)
  const project = join(workspace, '公开 项目')
  await mkdir(project)
  await writeFile(join(project, 'package.json'), options.manifest ?? pkg)
  await writeFile(join(project, 'pnpm-lock.yaml'), input)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: 'desktop', dir: home, home, cwd: workspace, patchPath: '', installAnchor: '',
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.provide('deepseekAuthBilling', () => 'account')
  ctx.provide('communityToolTarget', process.platform === 'win32' ? 'win32-x64' : 'darwin-arm64')
  const sessionId = brandString<SessionId>('c5-node')
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode, workspaceRoot: workspace, sessionId }) })
  const ensure = vi.fn(async (): Promise<WorkspaceDependencies> => {
    if (options.runtime) return options.runtime
    throw new Error('runtime must not be called')
  })
  ctx.provide('workspaceRuntime', { ensure })
  await ctx.plugin(LocalFileSystem)
  let temp: string | undefined
  if (mode === 'workspace-write') {
    await ctx.plugin(LocalSandbox, {})
    if (options.sessionTemp && process.platform !== 'win32') {
      const path = await realpath(await mkdtemp(join(tmpdir(), 'dsh-')))
      onTestFinished(() => rm(path, { recursive: true, force: true }))
      temp = path
      const confine = ctx.sandbox.confine.bind(ctx.sandbox)
      vi.spyOn(ctx.sandbox, 'confine').mockImplementation(async (...args) => ({ ...await confine(...args), sessionTempDir: path }))
    }
  }
  await ctx.plugin(LocalSubprocess)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const launches = vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
    const child = spawn(spec)
    if (!options.afterProcess || !spec.cwd) return child
    const { afterProcess } = options
    const cwd = spec.cwd
    return { ...child, done: child.done.then((result) => { afterProcess(spec.argv, cwd); return result }) }
  })
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(Mirror, { publicNpmTarballs: options.pins ?? [] })
  const answer = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalOutcome> => 'rejected')
  ctx.on('approval/request', answer)
  const session = await createUnpublishedSession(ctx, { id: sessionId })
  session.append('turn/start', { turn: 1 })
  const agent = await scopedAgent(ctx, session)
  function call(arguments_: object = { project: '公开 项目', output: '新 项目' }) {
    return executeToolFixture(ctx, {
      callId: brandString<ToolCallId>('call'), name: 'cn_npm_install', arguments: arguments_, agent,
      signal: new AbortController().signal,
    })
  }
  return { answer, call, ensure, home, launches, project, workspace, temp }
}

it('asks before obtaining Node or making any download', async () => {
  const { answer, call, ensure, workspace } = await boot()
  expect(await call()).toMatchObject({ error: { info: { code: 'APPROVAL_REJECTED' } } })
  expect(answer.mock.calls[0]?.[0].reason).toContain('registry.npmmirror.com')
  expect(answer.mock.calls[0]?.[0].reason).toContain('is-number@7.0.0')
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readdir(workspace)).toEqual(['公开 项目'])
})

it.each([
  ['private scope', pkg.replace('is-number', '@corp/tool'), lock.replaceAll('is-number', '@corp/tool')],
  ['unknown name', pkg.replace('is-number', 'fixture-private'), lock.replaceAll('is-number', 'fixture-private')],
  ['missing SRI', pkg, lock.replace('integrity: ' + pin, '')],
  ['private tarball', pkg, lock.replace('integrity: ' + pin, 'integrity: ' + pin + ', tarball: https://npm.example.test/is-number.tgz')],
  ['incomplete closure', pkg, lock.replace('is-number@7.0.0: {}', 'is-number@7.0.0: {dependencies: {unlisted: 1.0.0}}')],
  ['lifecycle script', pkg.replace('"private":true', '"private":true,"scripts":{"postinstall":"exit 1"}'), lock],
])('refuses %s before contacting a public registry', async (_label, manifest, input) => {
  const { answer, call, ensure, project } = await boot(input, 'danger-full-access', { manifest })
  expect((await call()).error?.info?.code).toMatch(/^CN_NODE_/u)
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readFile(join(project, 'package.json'), 'utf8')).toBe(manifest)
  expect(await readFile(join(project, 'pnpm-lock.yaml'), 'utf8')).toBe(input)
})

it.each(['.npmrc', 'pnpm-workspace.yaml', 'package-lock.json', '.pnpmfile.cjs'])('refuses project configuration in %s', async (file) => {
  const { answer, call, ensure, workspace } = await boot()
  await writeFile(join(workspace, file), 'registry=https://npm.example.test/')
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_PRIVATE_CONFIG' } } })
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

it('refuses an ambient private registry and preserves its config', async () => {
  const { answer, call, ensure } = await boot()
  vi.stubEnv('npm_config_registry', 'https://npm.example.test/')
  if (process.platform !== 'win32') vi.stubEnv('NPM_CONFIG_REGISTRY', 'https://registry.npmjs.org/')
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_PRIVATE_CONFIG' } } })
  expect(process.env.npm_config_registry).toBe('https://npm.example.test/')
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

const registryConfig = 'registry=https://private.example.test/\n'
const inlineAuth = JSON.stringify({ 'https://private.example.test/': { '@': { authToken: 'fixture-value' } } })

async function privateConfig(home: string, source: string): Promise<void> {
  const path = join(home, 'pnpm', 'auth.ini')
  await mkdir(dirname(path), { recursive: true })
  if (source === 'auth.ini') {
    await writeFile(path, registryConfig)
  } else if (source === 'PNPM_CONFIG_NPMRC_AUTH_FILE') {
    const custom = join(home, 'custom.npmrc')
    await writeFile(custom, registryConfig)
    vi.stubEnv(source, custom)
  } else {
    vi.stubEnv(source, inlineAuth)
  }
}

it.each(['auth.ini', 'PNPM_CONFIG_NPMRC_AUTH_FILE', 'PNPM_CONFIG__AUTH'])('refuses private pnpm settings in %s', async (source) => {
  const { answer, call, ensure, home } = await boot()
  await privateConfig(home, source)
  const result = await call()
  expect(result).toMatchObject({ error: { info: { code: 'CN_NODE_PRIVATE_CONFIG' } } })
  expect(JSON.stringify(result)).not.toContain('private.example.test')
  expect(JSON.stringify(result)).not.toContain('fixture-value')
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

it.each(['auth.ini', 'PNPM_CONFIG_NPMRC_AUTH_FILE', 'PNPM_CONFIG__AUTH'])('rechecks pnpm %s after approval', async (source) => {
  const { answer, call, ensure, home } = await boot()
  answer.mockImplementationOnce(async () => {
    await privateConfig(home, source)
    return 'allowed-once'
  })
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_PRIVATE_CONFIG' } } })
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

it('respects an approved project changing before dispatch', async () => {
  const { answer, call, ensure, project } = await boot()
  answer.mockImplementationOnce(async () => {
    await writeFile(join(project, '.npmrc'), 'registry=https://private.example.test/')
    return 'allowed-once'
  })
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_PRIVATE_CONFIG' } } })
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

const pnpm = fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))
const runtime = { node: process.execPath, pnpm, python: '', pythonPackages: '', pythonDistributions: {} }
const canPublish = process.platform === 'darwin' || process.platform === 'win32'

it.each([
  { engines: { node: '<1.0.0' } },
  { engines: { pnpm: '<1.0.0' } },
  { packageManager: 'pnpm@1.0.0' },
])('rejects a mismatched project runtime before any download (%j)', async (fields) => {
  const manifest = JSON.stringify({ private: true, dependencies: { 'is-number': '7.0.0' }, ...fields })
  const { answer, call, launches, workspace } = await boot(lock, 'danger-full-access', { manifest, runtime })
  answer.mockResolvedValue('allowed-once')
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_RUNTIME_INCOMPATIBLE' } } })
  expect(launches.mock.calls.some(([spec]) => spec.argv.includes('--version'))).toBe(true)
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readdir(workspace)).toEqual(['公开 项目'])
})

it('refuses to stage a project under a temporary directory inside the workspace', async () => {
  const { answer, call, ensure, workspace } = await boot()
  const temp = join(workspace, 'temp')
  await mkdir(temp)
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, temp)
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_STAGING_UNAVAILABLE' } } })
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readdir(temp)).toEqual([])
})

it('refuses a packageManager hash that the bundled runtime cannot establish', async () => {
  const manifest = pkg.replace('"private":true', '"private":true,"packageManager":"pnpm@11.28.5+sha512.' + 'a'.repeat(128) + '"')
  const { answer, call, ensure } = await boot(lock, 'danger-full-access', { manifest })
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_LOCK_INVALID' } } })
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

async function tarball(name: string, options: { dependencies?: Record<string, string>; scripts?: Record<string, string> } = {}) {
  const source = await realpath(await mkdtemp(join(tmpdir(), 'dsh Node fixture ')))
  onTestFinished(() => rm(source, { force: true, recursive: true }))
  const data = join(source, 'package')
  await mkdir(data)
  await writeFile(join(data, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...options }))
  await writeFile(join(data, 'index.js'), options.dependencies ? "module.exports = require('fixture-leaf') + 1" : 'module.exports = 41')
  const file = join(source, name + '.tgz')
  await c({ cwd: source, file, gzip: true, portable: true }, ['package'])
  const bytes = await readFile(file)
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { file, record: { name, version: '1.0.0', bytes: bytes.length, integrity, sha256, mirror: true } }
}

function fixtureLock(record: NpmFile) {
  return {
    manifest: pkg.replace('is-number', record.name).replace('7.0.0', '1.0.0'),
    input: lock.replaceAll('is-number', record.name).replaceAll('7.0.0', '1.0.0').replace(pin, record.integrity),
  }
}

it.each([
  ['corrupt SRI', { mismatch: true }, 'CN_NODE_ARCHIVE_INVALID'],
  ['install lifecycle script', { scripts: { install: 'exit 1' } }, 'CN_NODE_LOCK_INVALID'],
  ['incomplete authenticated dependency metadata', { dependencies: { 'fixture-leaf': '^1.0.0' } }, 'CN_NODE_LOCK_INVALID'],
] as const)('does not reroute a verified source after %s', async (_label, options, code) => {
  const fixture = await tarball('fixture-parent', 'mismatch' in options ? {} : options)
  const record = 'mismatch' in options ? { ...fixture.record, integrity: pin } : fixture.record
  const { manifest, input } = fixtureLock(record)
  const { answer, call, launches, workspace } = await boot(input, 'danger-full-access', { manifest, pins: [record], runtime })
  answer.mockResolvedValue('allowed-once')
  fetchVerified.mockResolvedValue(fixture.file)
  expect(await call()).toMatchObject({ error: { info: { code } } })
  expect(fetchVerified).toHaveBeenCalledOnce()
  expect(launches.mock.calls.map(([cmd]) => cmd.argv)).toEqual([[process.execPath, '--version']])
  expect(await readdir(workspace)).toEqual(['公开 项目'])
})

// A real offline install starts separate Node processes for version checks, fetch and install.
const offlineInstall = { timeout: Math.max(30_000, coverageTestTimeoutOptions(process.env[COVERAGE_TEST_TIMEOUT_ENV]).testTimeout ?? 0) }

it('refuses a post-install file change before delivering the new project', offlineInstall, async () => {
  const fixture = await tarball('fixture-parent')
  const { manifest, input } = fixtureLock(fixture.record)
  const { answer, call, launches, workspace } = await boot(input, 'danger-full-access', {
    manifest, pins: [fixture.record], runtime,
    afterProcess(argv, cwd) {
      if (argv.includes('install')) appendFileSync(join(cwd, 'node_modules', 'fixture-parent', 'index.js'), '\n// edited')
    },
  })
  answer.mockResolvedValue('allowed-once')
  fetchVerified.mockResolvedValue(fixture.file)
  expect(await call()).toMatchObject({ error: { info: { code: 'CN_NODE_INSTALL_MISMATCH' } } })
  expect(launches).toHaveBeenCalledTimes(3)
  expect(fetchVerified).toHaveBeenCalledOnce()
  expect(await readdir(workspace)).not.toContain('新 项目')
})

it.skipIf(!canPublish).each(['mkdir', 'writeFile'] as const)('keeps delivery private when %s overlaps an output ancestor move', offlineInstall, async (kind) => {
  const fixture = await tarball('fixture-parent')
  const { manifest, input } = fixtureLock(fixture.record)
  const { answer, call, workspace } = await boot(input, 'danger-full-access', { manifest, pins: [fixture.record], runtime })
  const destinationParent = join(workspace, 'output parent')
  const moved = join(dirname(workspace), 'moved out of workspace')
  await mkdir(destinationParent)
  await writeFile(join(destinationParent, 'concurrent.txt'), 'keep this content')
  let swapped = false
  beforeCopy.mockImplementation(async (op, path) => {
    if (op !== kind || swapped) return
    if (kind === 'mkdir' && basename(path) !== 'node_modules') return
    if (kind === 'writeFile' && (basename(path) !== 'package.json'
      || (!path.includes(sep + 'delivery' + sep) && !path.includes(sep + '.dsh-node-')))) return
    swapped = true
    await rename(destinationParent, moved)
    await symlink(moved, destinationParent, process.platform === 'win32' ? 'junction' : 'dir')
  })
  answer.mockResolvedValue('allowed-once')
  fetchVerified.mockResolvedValue(fixture.file)
  const result = await call({ project: '公开 项目', output: 'output parent/新 项目' })
  expect(swapped).toBe(true)
  expect(result.isError).toBe(true)
  expect(await readdir(moved)).toEqual(['concurrent.txt'])
  expect(await readFile(join(moved, 'concurrent.txt'), 'utf8')).toBe('keep this content')
})

it.skipIf(!canPublish)('validates the full dependency tree and copies only verified package files after a real offline installation', offlineInstall, async () => {
  const parent = await tarball('fixture-parent', { dependencies: { 'fixture-leaf': '^1.0.0' } })
  const leaf = await tarball('fixture-leaf')
  const pnpmPackage: unknown = JSON.parse(await readFile(join(dirname(dirname(pnpm)), 'package.json'), 'utf8'))
  if (!pnpmPackage || typeof pnpmPackage !== 'object' || !('version' in pnpmPackage) || typeof pnpmPackage.version !== 'string') {
    throw new TypeError('expected a bundled pnpm version')
  }
  const manifest = JSON.stringify({
    private: true, dependencies: { 'fixture-parent': '^1.0.0' },
    engines: { node: process.versions.node, pnpm: pnpmPackage.version }, packageManager: 'pnpm@' + pnpmPackage.version,
  })
  const input = fixtureLock(parent.record).input.replace('specifier: 1.0.0', 'specifier: ^1.0.0')
    .replace('snapshots:', '  fixture-leaf@1.0.0:\n    resolution: {integrity: ' + leaf.record.integrity + '}\nsnapshots:')
    .replace('fixture-parent@1.0.0: {}', 'fixture-parent@1.0.0: {dependencies: {fixture-leaf: 1.0.0}}\n  fixture-leaf@1.0.0: {}')
  const callArgs = { project: '公开 项目', output: '新 项目' }
  const { answer, call, launches, workspace, project, home } = await boot(input, 'danger-full-access', {
    runtime, pins: [parent.record, leaf.record], manifest,
  })
  await writeFile(join(home, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
  fetchVerified.mockImplementation(async item => item.key.includes('fixture-parent') ? parent.file : leaf.file)
  answer.mockResolvedValue('allowed-once')
  const output = join(workspace, callArgs.output)
  expect(await call(callArgs)).toMatchObject({ value: { node: process.execPath, dir: output } })
  expect(fetchVerified).toHaveBeenCalledTimes(2)
  expect(fetchVerified.mock.calls[0]?.[0].sources[0]?.url).toContain('https://registry.npmmirror.com/')
  expect(launches.mock.calls.map(([cmd]) => cmd.argv)).toEqual([
    [process.execPath, '--version'],
    expect.arrayContaining([pnpm, '--version']),
    expect.arrayContaining([pnpm, 'fetch', '--offline', '--ignore-scripts']),
    expect.arrayContaining([pnpm, 'install', '--offline', '--frozen-lockfile', '--ignore-scripts']),
  ])
  const run = promisify(execFile)
  const { stdout } = await run(process.execPath, ['-p', "require('fixture-parent')"], { cwd: output })
  expect(stdout.trim()).toBe('42')
  expect(await readdir(join(output, 'node_modules'))).toEqual(['fixture-leaf', 'fixture-parent'])
  expect(await readFile(join(output, 'package.json'), 'utf8')).toBe(manifest)
  expect(await readFile(join(output, 'pnpm-lock.yaml'), 'utf8')).toBe(input)
  expect(await readdir(project)).toEqual(['package.json', 'pnpm-lock.yaml'])
  expect(await readdir(workspace)).toEqual([callArgs.project, callArgs.output].sort())
  expect(await readFile(join(home, '.npmrc'), 'utf8')).toBe('registry=https://registry.npmjs.org/\n')
})

it.skipIf(!canPublish)('runs offline pnpm in the Session temp grant and delivers outside that grant under workspace-write', offlineInstall, async () => {
  const fixture = await tarball('fixture-parent')
  const { manifest, input } = fixtureLock(fixture.record)
  const { answer, call, launches, workspace, temp } = await boot(input, 'workspace-write', {
    runtime, pins: [fixture.record], manifest, sessionTemp: true,
  })
  answer.mockResolvedValue('allowed-once')
  fetchVerified.mockResolvedValue(fixture.file)
  const output = join(workspace, '新 项目')
  expect(await call()).toMatchObject({ value: { node: process.execPath, dir: output } })
  expect(launches).toHaveBeenCalledTimes(3)
  for (const [spec] of launches.mock.calls.slice(1)) {
    const directory = temp ?? spec.argv[spec.argv.indexOf('--temp') + 1]!
    expect(directory).not.toBe(tmpdir())
    expect(spec.argv).toEqual(expect.arrayContaining(['--', process.execPath, pnpm, '--offline', '--ignore-scripts']))
    expect(spec.cwd).toContain('dsh-public-node-')
    expect(dirname(dirname(spec.cwd))).toBe(await realpath(directory))
    expect(dirname(spec.env!.HOME!)).toBe(dirname(spec.cwd))
    expect(dirname(spec.argv[spec.argv.indexOf('--store-dir') + 1]!)).toBe(dirname(spec.cwd))
    expect(await readdir(directory)).not.toContain(basename(dirname(spec.cwd)))
  }
  expect(await readdir(workspace)).toEqual(['公开 项目', '新 项目'])
  expect(await readFile(join(output, 'package.json'), 'utf8')).toBe(manifest)
  expect(await readFile(join(output, 'pnpm-lock.yaml'), 'utf8')).toBe(input)
})

it.runIf(process.platform === 'win32')('rejects edited manifest bytes even when the sandbox grant changes ctime and mtime is restored', async () => {
  const setup = await boot(lock, 'workspace-write', {
    runtime, sessionTemp: true,
    afterProcess() {
      writeFileSync(path, pkg.replace('7.0.0', '8.0.0'))
      utimesSync(path, 1, 1)
    },
  })
  const path = join(setup.project, 'package.json')
  utimesSync(path, 1, 1)
  setup.answer.mockResolvedValue('allowed-once')
  expect(await setup.call()).toMatchObject({ error: { info: { code: 'CN_NODE_WORKSPACE_CHANGED' } } })
  expect(setup.launches).toHaveBeenCalledOnce()
  expect(fetchVerified).not.toHaveBeenCalled()
})

it.skipIf(!canPublish)('stops before downloads if the Session temp grant supplies private pnpm configuration', async () => {
  let settings: string | undefined
  const setup = await boot(lock, 'workspace-write', {
    runtime, sessionTemp: true,
    afterProcess(argv) {
      const grant = setup.temp ?? argv[argv.indexOf('--temp') + 1]!
      settings = join(grant, '.npmrc')
      appendFileSync(settings, registryConfig)
    },
  })
  setup.answer.mockResolvedValue('allowed-once')
  expect(await setup.call()).toMatchObject({ error: { info: { code: 'CN_NODE_PRIVATE_CONFIG' } } })
  expect(setup.launches).toHaveBeenCalledOnce()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readFile(settings!, 'utf8')).toBe(registryConfig)
  expect(await readdir(setup.workspace)).toEqual(['公开 项目'])
})
