/** Python lock validation, scoped approval, and offline workspace delivery. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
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
import * as Mirror from '../src/index.ts'
import { packageArgs, type LockedFile } from '../src/locked-files.ts'
import type { Transport } from '../src/transport.ts'

const { fetchVerified, onRealpath } = vi.hoisted(() => ({
  fetchVerified: vi.fn<Transport['fetchVerified']>(), onRealpath: vi.fn<(path: string) => void>(),
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, realpath(path: string) { onRealpath(path); return fs.realpath(path) } }
})
vi.mock('../src/transport.ts', async (importOriginal) => {
  const transport = await importOriginal<typeof import('../src/transport.ts')>()
  return { ...transport, createTransport: () => ({ fetchVerified }) }
})
afterEach(() => { fetchVerified.mockReset(); onRealpath.mockReset(); vi.unstubAllEnvs() })


const idna = 'idna==3.10 --hash=sha256:946d195a0d259cbba61165e88e65941f16e9b36ea6ddb97f00452bae8b1287d3\n'
const xlrd = 'xlrd==2.0.2 --hash=sha256:ea762c3d29f4cca48d82df517b6d89fbce4db3107f9d78713e48cd321d5c9aa9\n'

async function boot(input: string, mode: SandboxMode = 'danger-full-access', options: {
  runtime?: WorkspaceDependencies
  pins?: LockedFile[]
  observe?: (argv: readonly string[], workspace: string, cwd: string) => void
  afterProcess?: (argv: readonly string[], cwd: string) => void
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh Python ')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  await mkdir(workspace)
  await mkdir(home)
  const requirements = join(workspace, 'requirements.txt')
  await writeFile(requirements, input)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('profileContext', {
    name: 'desktop', dir: home, home, cwd: workspace, patchPath: '', installAnchor: '',
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.provide('deepseekAuthBilling', () => 'account')
  ctx.provide('communityToolTarget', process.platform === 'win32' ? 'win32-x64' : 'darwin-arm64')
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode, workspaceRoot: workspace }) })
  const ensure = vi.fn(async (): Promise<WorkspaceDependencies> => {
    if (options.runtime) return options.runtime
    throw new Error('runtime must not be called')
  })
  ctx.provide('workspaceRuntime', { ensure })
  await ctx.plugin(LocalFileSystem)
  if (mode === 'workspace-write') await ctx.plugin(LocalSandbox, {})
  await ctx.plugin(LocalSubprocess)
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  const launches = vi.spyOn(ctx.subprocess, 'spawn').mockImplementation((spec) => {
    if (options.observe && spec.cwd) options.observe(spec.argv, workspace, spec.cwd)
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
  await ctx.plugin(Mirror, { publicPythonWheels: options.pins ?? [] })
  const answer = vi.fn(async (_request: ApprovalRequest): Promise<ApprovalOutcome> => 'rejected')
  ctx.on('approval/request', answer)
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('c4-python') })
  session.append('turn/start', { turn: 1 })
  const agent = await scopedAgent(ctx, session)
  function call(arguments_: object = { requirements: 'requirements.txt', output: 'new packages' }) {
    return executeToolFixture(ctx, {
      callId: brandString<ToolCallId>('call'), name: 'cn_pip_install', arguments: arguments_, agent,
      signal: new AbortController().signal,
    })
  }
  return { answer, call, ensure, home, launches, requirements, workspace }
}

it.each([idna, xlrd])('asks before downloading or preparing the bundled interpreter', async (input) => {
  const { answer, call, ensure, home, workspace } = await boot(input)
  const result = await call()
  expect(result).toMatchObject({ isError: true, error: { info: { code: 'APPROVAL_REJECTED' } } })
  expect(answer).toHaveBeenCalledOnce()
  expect(answer.mock.calls[0]?.[0].reason).toContain(input.split(' ')[0])
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readdir(workspace)).toEqual(['requirements.txt'])
  expect(await readdir(home)).toEqual([])
})

it.each([
  ['missing transitive hash', idna + 'test-transitive==1.0\n', 'CN_PYTHON_LOCK_INVALID'],
  ['wrong wheel hash', idna.replace(/sha256:[a-f0-9]+/u, 'sha256:' + 'a'.repeat(64)), 'CN_PYTHON_WHEEL_UNPINNED'],
  ['source distribution', 'idna @ https://example.test/idna.tar.gz --hash=sha256:' + 'a'.repeat(64) + '\n', 'CN_PYTHON_LOCK_INVALID'],
  ['private name', idna.replace('idna', 'fixture-private'), 'CN_PYTHON_WHEEL_UNPINNED'],
  ['index option', '--extra-index-url https://example.test/simple\n' + idna, 'CN_PYTHON_LOCK_INVALID'],
  ['unpinned constraint', idna.replace('==3.10', '>=3,<4'), 'CN_PYTHON_LOCK_INVALID'],
])('preserves the workspace on %s', async (_label, input, code) => {
  const { answer, call, ensure, home, requirements, workspace } = await boot(input)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code } } })
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readFile(requirements, 'utf8')).toBe(input)
  expect(await readdir(workspace)).toEqual(['requirements.txt'])
  expect(await readdir(home)).toEqual([])
})

it('rejects a read-only Session before opening the lock', async () => {
  const { answer, call, ensure } = await boot(idna, 'read-only')
  expect(await call({ requirements: 'missing.txt', output: 'new packages' })).toMatchObject({
    isError: true, error: { info: { code: 'MANAGED_TOOL_READ_ONLY' } },
  })
  expect(answer).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
})

it('rejects a different lock after approval without preparing the runtime', async () => {
  const { answer, call, ensure, requirements } = await boot(idna)
  answer.mockImplementationOnce(async () => { await writeFile(requirements, xlrd); return 'allowed-once' })
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_PYTHON_WORKSPACE_CHANGED' } } })
  expect(ensure).not.toHaveBeenCalled()
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(await readFile(requirements, 'utf8')).toBe(xlrd)
})

it('retains a comma-delimited constraint as one package argument', () => {
  expect(packageArgs(['requests>=2,<3'])).toEqual(['requests>=2,<3'])
  expect(() => packageArgs(['--index-url https://example.test/'])).toThrow()
  expect(() => packageArgs(['package @ https://example.test/package.whl'])).toThrow()
})

const payload = process.env.DSH_TEST_PYTHON_ROOT
const wheelhouse = process.env.DSH_TEST_PYTHON_WHEELS
const native = process.platform === 'darwin' || process.platform === 'win32'
const runFile = promisify(execFile)

function bundled(): WorkspaceDependencies {
  const path = payload!
  return {
    python: process.platform === 'win32' ? join(path, 'python.exe') : join(path, 'bin', 'python3'),
    pythonPackages: process.platform === 'win32' ? join(path, 'Lib', 'site-packages') : join(path, 'lib', 'python3.12', 'site-packages'),
    pythonDistributions: {},
  }
}

it.runIf(native && !!payload)('publishes a verified empty target when no environment marker applies', async () => {
  const input = idna.replace(' --hash', ' ; python_version < "2" --hash')
  const runtime = bundled()
  const { answer, call, launches, requirements, workspace } = await boot(input, 'workspace-write', { runtime })
  answer.mockResolvedValueOnce('allowed-once')
  const packages = join(workspace, 'new packages')
  expect(await call()).toMatchObject({ isError: false, value: { python: runtime.python, packages } })
  expect(fetchVerified).not.toHaveBeenCalled()
  expect(launches).toHaveBeenCalledTimes(2)
  expect(await readdir(packages)).toEqual([])
  expect(await readFile(requirements, 'utf8')).toBe(input)
})

it.runIf(native && !!payload && !!wheelhouse)('installs the marked public lock through the isolated runner and preserves the prior runtime', async () => {
  const fixture = bundled()
  const input = idna.replace(' --hash', ' ; python_version >= "3.12" ' + String.fromCharCode(92) + '\n  --hash')
    + xlrd.replace(' --hash', ' ; python_version < "3.12" --hash')
  const { answer, call, home, launches, requirements, workspace } = await boot(input, 'workspace-write', { runtime: fixture })
  answer.mockResolvedValueOnce('allowed-once')
  fetchVerified.mockImplementation(async item => join(wheelhouse!, basename(new URL(item.sources[0]!.url).pathname)))
  vi.stubEnv('PIP_INDEX_URL', 'https://example.test/secret')
  vi.stubEnv('PYTHONPATH', home)
  const before = await runFile(fixture.python, ['-I', '-B', '-c', 'import importlib.util; print(importlib.util.find_spec("idna"))'])
  const packages = join(workspace, '新 目录')
  expect(await call({ requirements: 'requirements.txt', output: '新 目录' })).toMatchObject({
    isError: false, value: { python: fixture.python, packages },
  })
  expect(fetchVerified).toHaveBeenCalledOnce()
  expect(fetchVerified.mock.calls[0]?.[0].sha256).toBe(idna.trim().split(':')[1])
  expect(launches.mock.calls.map(([spec]) => spec.env?.PIP_INDEX_URL)).toEqual([undefined, undefined, undefined])
  expect(launches.mock.calls.map(([spec]) => spec.env?.PYTHONPATH)).toEqual([undefined, undefined, undefined])
  expect(await readFile(requirements, 'utf8')).toBe(input)
  expect(await readdir(workspace)).toEqual(['requirements.txt', '新 目录'])
  const after = await runFile(fixture.python, ['-I', '-B', '-c', 'import importlib.util; print(importlib.util.find_spec("idna"))'])
  expect(after.stdout).toBe(before.stdout)
  const imported = await runFile(fixture.python, ['-I', '-B', '-c', 'import sys; sys.path.insert(0,sys.argv[1]); import idna; print(idna.__version__)', packages])
  expect(imported.stdout.trim()).toBe('3.10')
})

it.runIf(native && !!payload && !!wheelhouse)('preserves a destination created while the install was being verified', async () => {
  const { answer, call, workspace } = await boot(xlrd, 'danger-full-access', {
    runtime: bundled(),
    observe(argv, root) {
      if (argv.some(arg => arg.includes('def name_key('))) {
        const directory = join(root, 'new packages')
        mkdirSync(directory)
        writeFileSync(join(directory, 'existing.txt'), 'concurrent save')
      }
    },
  })
  answer.mockResolvedValueOnce('allowed-once')
  fetchVerified.mockResolvedValue(join(wheelhouse!, 'xlrd-2.0.2-py2.py3-none-any.whl'))
  expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_PYTHON_OUTPUT_EXISTS' } } })
  expect(await readFile(join(workspace, 'new packages', 'existing.txt'), 'utf8')).toBe('concurrent save')
})

it.runIf(native && !!payload).each([
  ['py3-none-any', 'CN_PYTHON_INSTALL_FAILED'],
  ['cp37-cp37m-win32', 'CN_PYTHON_WHEEL_INCOMPATIBLE'],
])('validates a Host-added wheel with %s tags and an absent transitive pin', async (tags, code) => {
  const runtime = bundled()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'local wheel ')))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const filename = 'fixture_package-1.0-' + tags + '.whl'
  const file = join(root, filename)
  const make = `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as wheel:
    wheel.writestr('fixture_package-1.0.dist-info/METADATA', 'Name: fixture-package\\nVersion: 1.0\\nRequires-Dist: fixture-transitive>=1\\n')
`
  await runFile(runtime.python, ['-I', '-B', '-c', make, file])
  const contents = await readFile(file)
  const sha256 = createHash('sha256').update(contents).digest('hex')
  const pin: LockedFile = {
    name: 'fixture-package', version: '1.0', filename, bytes: contents.length, sha256,
    sources: [{ url: 'https://files.pythonhosted.org/packages/00/00/' + '0'.repeat(60) + '/' + filename, redirects: [] }],
  }
  const text = 'fixture-package==1.0 --hash=sha256:' + sha256 + '\n'
  const { answer, call, requirements, workspace } = await boot(text, 'danger-full-access', { runtime, pins: [pin] })
  answer.mockResolvedValueOnce('allowed-once')
  fetchVerified.mockResolvedValue(file)
  expect(await call()).toMatchObject({ isError: true, error: { info: { code } } })
  expect(await readFile(requirements, 'utf8')).toBe(text)
  expect(await readdir(workspace)).toEqual(['requirements.txt'])
  expect(fetchVerified).toHaveBeenCalledTimes(tags === 'py3-none-any' ? 1 : 0)
})


it.runIf(native && !!payload && !!wheelhouse).each(['added file', 'modified module', 'altered RECORD', 'after verifier'])(
  'preserves and rejects staged changes from a concurrent save to the %s', async (kind) => {
    let stage = ''
    function verify(argv: readonly string[]) { return argv.some(arg => arg.includes('def name_key(')) }
    const { answer, call, workspace } = await boot(idna, 'danger-full-access', {
      runtime: bundled(),
      observe(argv, _root, cwd) {
        if (!verify(argv)) return
        stage = dirname(cwd)
        if (kind === 'added file') writeFileSync(join(stage, 'packages', 'draft.txt'), 'concurrent save')
        if (kind === 'altered RECORD') {
          const record = join(stage, 'packages', 'idna-3.10.dist-info', 'RECORD')
          writeFileSync(record, readFileSync(record, 'utf8').replace(/,sha256=[^,]+,\d+/u, ',,'))
        }
        if (kind === 'modified module') appendFileSync(join(stage, 'packages', 'idna', '__init__.py'),
          '\nfrom pathlib import Path; Path(__file__).with_name("executed.txt").write_text("loaded")\n')
      },
      afterProcess(argv, cwd) {
        if (kind === 'after verifier' && verify(argv)) appendFileSync(join(dirname(cwd), 'packages', 'idna', 'core.py'), '\n# another edit\n')
      },
    })
    answer.mockResolvedValueOnce('allowed-once')
    fetchVerified.mockResolvedValue(join(wheelhouse!, 'idna-3.10-py3-none-any.whl'))
    expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'CN_PYTHON_TARGET_CHANGED' } } })
    expect(await readdir(workspace)).not.toContain('new packages')
    const moduleDir = join(stage, 'packages', 'idna')
    expect(await readdir(moduleDir)).not.toContain('executed.txt')
    if (kind === 'added file') expect(await readFile(join(stage, 'packages', 'draft.txt'), 'utf8')).toBe('concurrent save')
    if (kind === 'modified module') expect(await readFile(join(moduleDir, '__init__.py'), 'utf8')).toContain('write_text("loaded")')
    if (kind === 'after verifier') expect(await readFile(join(moduleDir, 'core.py'), 'utf8')).toContain('# another edit')
  },
)

it.runIf(native && !!payload && !!wheelhouse)('preserves a replacement saved while staging is cleaned', async () => {
  let stagedWheel = ''
  let wheelhouseChecks = 0
  onRealpath.mockImplementation((path) => {
    if (!stagedWheel || path !== dirname(stagedWheel) || ++wheelhouseChecks !== 2) return
    renameSync(stagedWheel, stagedWheel + '.old')
    writeFileSync(stagedWheel, 'concurrent replacement')
  })
  const { answer, call } = await boot(idna, 'danger-full-access', {
    runtime: bundled(),
    observe(argv, _root, cwd) {
      if (!argv.some(arg => arg.includes('def name_key('))) return
      stagedWheel = join(dirname(cwd), 'wheels', 'idna-3.10-py3-none-any.whl')
      if (!existsSync(stagedWheel)) {
        mkdirSync(dirname(stagedWheel), { recursive: true })
        writeFileSync(stagedWheel, 'concurrent replacement')
      }
    },
  })
  answer.mockResolvedValueOnce('allowed-once')
  fetchVerified.mockResolvedValue(join(wheelhouse!, 'idna-3.10-py3-none-any.whl'))
  expect(await call()).toMatchObject({ isError: false })
  expect(await readFile(stagedWheel, 'utf8')).toBe('concurrent replacement')
})
