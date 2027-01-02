/** Install a complete public npm lock using only authenticated tarballs and bundled pnpm. */

import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { NPMMIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY } from '@deepseek-ai/dsh-plugin-manager/registry'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { defineTool, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { satisfies } from 'semver'
import type { StageConfig } from './extract.ts'
import { installedFiles, npmInventory, portablePart } from './npm-files.ts'
import { checkPackageManifest, invalidNodeLock, npmSources, planNodeLock } from './npm-lock.ts'
import { publishDirectory, sameDirectory } from './publish-directory.ts'
import type { Run } from './run.ts'
import { readPinned, sameFile, statIfPresent } from './store.ts'
import type { Transport } from './transport.ts'
import type { NpmFile } from './types.ts'

/** Model-facing Node tool name used in the Session approval hook. */
export const npmInstallName = 'cn_npm_install'

interface NodeRequest {
  readonly project: string
  readonly output: string
}

interface WorkspaceAccess {
  readonly fs: FileSystem
  readonly root: string
  readonly mode: SandboxMode
}

interface Directory {
  readonly path: string
  readonly stat: BigIntStats
}

const inputLimit = 64 * 1024
const conflicting = [
  '.pnpmfile.cjs', '.pnpmfile.mjs', '.pnpmfile.js', 'pnpmfile.cjs', 'pnpmfile.mjs',
  'pnpm-workspace.yaml', 'pnpm-workspace.yml', 'npm-shrinkwrap.json', 'package-lock.json',
  'yarn.lock', 'bun.lock', 'bun.lockb', '.yarnrc', '.yarnrc.yml', 'binding.gyp',
]

const pnpmConfig = `nodeLinker: hoisted
packageImportMethod: copy
verifyStoreIntegrity: true
ignorePnpmfile: true
managePackageManagerVersions: false
updateNotifier: false
`

const offlineBootstrap = `import { createRequire, syncBuiltinESMExports } from 'node:module'
const require = createRequire(process.execPath)
const offline = () => { throw new Error('Managed pnpm network access is disabled') }
require('node:net').Socket.prototype.connect = offline
require('node:net').Server.prototype.listen = offline
require('node:tls').connect = offline
require('node:dgram').createSocket = offline
for (const api of [require('node:dns'), require('node:dns').promises]) {
  for (const key of Object.keys(api)) {
    if (/^(?:lookup|resolve|reverse)/u.test(key)) api[key] = offline
  }
}
const child = require('node:child_process')
for (const key of ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync']) child[key] = offline
globalThis.fetch = offline
syncBuiltinESMExports()
`
const offlineImport = 'data:text/javascript;base64,' + Buffer.from(offlineBootstrap).toString('base64')

function pathError(): HarnessError {
  return new HarnessError('Use a pnpm project and a new output directory inside the current workspace.', 'CN_NODE_PATH_INVALID')
}

function changed(): HarnessError {
  return new HarnessError('The workspace, package manifest, or pnpm lock changed after review. Submit a new request.', 'CN_NODE_WORKSPACE_CHANGED')
}

function outputExists(): HarnessError {
  return new HarnessError('The Node output path already exists. Choose a new directory.', 'CN_NODE_OUTPUT_EXISTS')
}

function localPath(path: string, allowRoot = false): string {
  if (allowRoot && path === '.') return path
  const parts = path.split(/[\\/]/u)
  if (path.length > 1024 || parts.some(part => !portablePart(part))) throw pathError()
  return parts.join(sep)
}

async function directory(path: string): Promise<Directory> {
  const stat = await statIfPresent(path)
  if (!stat?.isDirectory() || await realpath(path) !== path) throw pathError()
  return { path, stat }
}

async function samePath(entry: Directory): Promise<boolean> {
  return sameDirectory(entry.stat, await statIfPresent(entry.path)) && await realpath(entry.path) === entry.path
}

async function checkedContents(path: string, signal: AbortSignal) {
  const original = await statIfPresent(path)
  if (!original?.isFile()) throw pathError()
  if (original.size > BigInt(inputLimit)) throw invalidNodeLock()
  const file = await open(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
  try {
    if (!sameFile(original, await file.stat({ bigint: true }))) throw changed()
    const bytes = Buffer.alloc(Number(original.size) + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    signal.throwIfAborted()
    if (bytesRead !== Number(original.size) || !sameFile(original, await file.stat({ bigint: true }))
      || !sameFile(original, await lstat(path, { bigint: true }))) throw changed()
    const content = bytes.subarray(0, bytesRead)
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content) } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause
      throw invalidNodeLock()
    }
    return { path, original, content, text }
  } finally { await file.close() }
}

function configError(): HarnessError {
  return new HarnessError('This pnpm project uses package-manager configuration that cannot enter the public lock workflow.', 'CN_NODE_PRIVATE_CONFIG')
}

function publicRegistry(value: string): boolean {
  return [OFFICIAL_NPM_REGISTRY, NPMMIRROR_REGISTRY].includes(value.endsWith('/') ? value : value + '/')
}

async function checkNpmrc(path: string, signal: AbortSignal): Promise<void> {
  if (!await statIfPresent(path)) return
  try {
    const { text } = await checkedContents(path, signal)
    for (const line of text.split(/\r?\n/u).map(line => line.trim())) {
      if (!line || line.startsWith(';') || line.startsWith('#')) continue
      const registry = /^registry[ \t]*=[ \t]*(https?:\/\/[^\s]+)$/u.exec(line)?.[1]
      if (registry === undefined || !publicRegistry(registry)) throw configError()
    }
  } catch (cause) {
    signal.throwIfAborted()
    if (!(cause instanceof HarnessError)) throw cause
    throw configError()
  }
}

async function checkConfig(project: string, signal: AbortSignal): Promise<void> {
  const home = homedir()
  for (const [key, value] of Object.entries(process.env)) {
    if (!value) continue
    if (/^(?:NPM|PNPM)_CONFIG_(?:USERCONFIG|GLOBALCONFIG|NPMRC_AUTH_FILE|_AUTH|@[^:]+:REGISTRY|\/\/.+)$/iu.test(key)
      || (/^(?:NPM|PNPM)_CONFIG_REGISTRY$/iu.test(key) && !publicRegistry(value))) throw configError()
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config')
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  if (![config, localAppData].every(path => isAbsolute(path) && (process.platform !== 'win32' || !path.includes('%')))) throw configError()
  const configDirs = [
    join(config, 'pnpm'), join(home, 'Library', 'Preferences', 'pnpm'), join(localAppData, 'pnpm', 'config'),
  ]
  let current = project
  for (;;) {
    signal.throwIfAborted()
    await checkNpmrc(join(current, '.npmrc'), signal)
    for (const name of conflicting) if (await statIfPresent(join(current, name))) throw configError()
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  if (process.platform !== 'win32') await checkNpmrc('/etc/npmrc', signal)
  await checkNpmrc(join(home, '.npmrc'), signal)
  for (const path of configDirs) {
    await checkNpmrc(join(path, 'auth.ini'), signal)
    if (await statIfPresent(join(path, 'rc')) || await statIfPresent(join(path, 'config.yaml'))) throw configError()
  }
}

function environment(control: string, temp: string): NodeJS.ProcessEnv {
  const systemRoot = process.platform === 'win32' && /^[a-z]:\\Windows$/iu.test(process.env.SystemRoot ?? '') ? process.env.SystemRoot : undefined
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, Path: join(systemRoot, 'System32') } : {}),
    ...(process.platform === 'darwin' ? { PATH: '/usr/bin' } : {}),
    HOME: control, USERPROFILE: control, XDG_CONFIG_HOME: control, XDG_CACHE_HOME: control,
    XDG_DATA_HOME: control, XDG_STATE_HOME: control, APPDATA: control, LOCALAPPDATA: control, PNPM_HOME: control,
    TMPDIR: temp, TMP: temp, TEMP: temp, CI: 'true',
  }
}

function runtimeIncompatible(tool: 'Node' | 'pnpm'): HarnessError {
  return new HarnessError('The bundled ' + tool + ' version does not satisfy the project manifest.', 'CN_NODE_RUNTIME_INCOMPATIBLE')
}

function stagingUnavailable(): HarnessError {
  return new HarnessError(
    'This workspace needs a same-volume system temporary directory outside its workspace tree.', 'CN_NODE_STAGING_UNAVAILABLE',
  )
}

/** Admit approved workspace locks and install them using private, offline pnpm invocations.
 * @param pins Independent Host pins keyed by exact package identity.
 * @param transport Verified anonymous HTTPS download cache.
 * @param workspace Resolve and recheck current Session workspace authority.
 * @param runtime Service that provides the bundled Node and pnpm paths.
 * @param isolatedRun Session process runner limited to the approved bundled Node executable.
 * @param byteLimit Maximum total compressed tarball bytes.
 * @param stageLimits Maximum combined entries and expanded bytes.
 * @returns Approval review and the matching tool execution.
 */
export function createNodeInstaller(
  pins: ReadonlyMap<string, NpmFile>, transport: Transport, workspace: (exec: ToolExecution) => WorkspaceAccess,
  runtime: () => WorkspaceRuntime, isolatedRun: (exec: ToolRunContext, node: string) => Run, byteLimit: number, stageLimits: StageConfig,
) {
  async function preflight(exec: ToolExecution, request: NodeRequest) {
    const { signal } = exec
    signal.throwIfAborted()
    const { root, mode, fs } = workspace(exec)
    const rootPath = fs.processPath(await fs.resolve(root, { signal }))
    if (!isAbsolute(root) || !isAbsolute(rootPath) || /^[\\/]{2}/u.test(rootPath)) throw pathError()
    const rootDir = await directory(rootPath)
    const input = join(rootPath, localPath(request.project, true))
    const output = join(rootPath, localPath(request.output))
    const project = await directory(input)
    const parent = await directory(dirname(output))
    async function checkPermission() {
      signal.throwIfAborted()
      const current = workspace(exec)
      if (current.root !== root || current.mode !== mode) throw changed()
      for (const entry of [rootDir, project, parent]) {
        const path = current.fs.processPath(await current.fs.resolve(entry.path, { cwd: rootPath, signal }))
        if (relative(path, entry.path) !== '' || !await samePath(entry)) throw changed()
      }
    }
    await checkPermission()
    if (await statIfPresent(output)) throw outputExists()
    await checkConfig(project.path, signal)
    const manifest = await checkedContents(join(input, 'package.json'), signal)
    const lock = await checkedContents(join(input, 'pnpm-lock.yaml'), signal)
    const install = planNodeLock(lock.path, lock.text, manifest.text, pins)
    if (Buffer.byteLength(install.localLock) > inputLimit || Buffer.byteLength(install.localManifest) > inputLimit) throw invalidNodeLock()
    const bytes = install.lock.packages.reduce((sum, file) => sum + file.bytes, 0)
    if (bytes > byteLimit) throw new HarnessError('The npm tarball set exceeds the configured size limit.', 'CN_NODE_TOO_LARGE')

    async function checkWorkspace() {
      await checkPermission()
      for (const entry of [manifest, lock]) {
        const current = await statIfPresent(entry.path)
        const { original } = entry
        if (!current) throw changed()
        if (sameFile(original, current)) continue
        // Windows sandbox ACL grants can change ctime without changing the reviewed inputs.
        if (process.platform !== 'win32' || mode !== 'workspace-write' || !current.isFile()
          || current.dev !== original.dev || current.ino !== original.ino || current.mode !== original.mode
          || current.nlink !== original.nlink || current.size !== original.size || current.mtimeNs !== original.mtimeNs) throw changed()
        const reread = await checkedContents(entry.path, signal)
        if (!sameFile(current, reread.original) || !entry.content.equals(reread.content)) throw changed()
      }
      await checkConfig(project.path, signal)
      signal.throwIfAborted()
    }
    await checkWorkspace()
    const tempParent = await directory(await realpath(tmpdir()))
    const tempRelative = relative(rootPath, tempParent.path)
    const outsideWorkspace = isAbsolute(tempRelative) || tempRelative === '..' || tempRelative.startsWith('..' + sep)
    if (!outsideWorkspace || tempParent.stat.dev !== parent.stat.dev) throw stagingUnavailable()
    return { request, parent, tempParent, output, manifest, lock, install, bytes, checkWorkspace }
  }

  const reviews = new WeakMap<ToolExecution, Awaited<ReturnType<typeof preflight>>>()
  function accessError(cause: unknown): HarnessError {
    return new HarnessError('Could not read the Node project or prepare its isolated installation.', 'CN_NODE_ACCESS', { cause })
  }

  return {
    async review(this: void, exec: ToolExecution, request: NodeRequest) {
      try {
        const plan = await preflight(exec, request)
        reviews.set(exec, plan)
        const packages = plan.install.lock.packages
        const names = packages.slice(0, 4).map(({ name, version }) => name + '@' + version).join(', ')
        const detail = names + (packages.length > 4 ? ' (+' + String(packages.length - 4) + ')' : '')
        const hosts = [...new Set(packages.flatMap(file => npmSources(file).flatMap(source => [
          new URL(source.url).hostname, ...source.redirects,
        ])))].join(', ')
        return {
          en: `Read the lock in ${JSON.stringify(request.project)} and install ${detail} offline in a new directory ${JSON.stringify(request.output)}. If absent from the Host cache, download up to ${plan.bytes} bytes from ${hosts}.`,
          zh: `读取 ${JSON.stringify(request.project)} 的锁文件，在新目录 ${JSON.stringify(request.output)} 离线安装 ${detail}。若 Host 缓存缺失，则从 ${hosts} 下载至多 ${plan.bytes} 字节。`,
        }
      } catch (cause) {
        exec.signal.throwIfAborted()
        if (cause instanceof HarnessError) throw cause
        throw accessError(cause)
      }
    },
    async prepareNode(this: void, exec: ToolRunContext, request: NodeRequest): Promise<{ node: string; dir: string }> {
      const { signal } = exec
      const reviewed = reviews.get(exec)
      reviews.delete(exec)
      if (!reviewed || reviewed.request.project !== request.project || reviewed.request.output !== request.output) throw changed()
      const plan = reviewed
      let published = false
      try {
        await plan.checkWorkspace()
        if (await statIfPresent(plan.output)) throw outputExists()
        const { node, pnpm: preparedPnpm } = await runtime().ensure()
        if (!node || !preparedPnpm || !isAbsolute(node) || !isAbsolute(preparedPnpm)) throw new HarnessError(
          'This Desktop installation does not have the bundled Node and pnpm runtime.', 'CN_NODE_RUNTIME_UNAVAILABLE',
        )
        const pnpm = preparedPnpm
        const run = isolatedRun(exec, node)
        await plan.checkWorkspace()
        if (!await samePath(plan.tempParent)) throw changed()
        const scratch = await directory(await mkdtemp(join(plan.tempParent.path, 'dsh-public-node-')))
        const children: Directory[] = []
        let session: { grant: Directory; work: Directory } | undefined
        async function privateDir(name: string, parent = session?.work ?? scratch) {
          const path = join(parent.path, name)
          await mkdir(path, { mode: 0o700 })
          const entry = await directory(path)
          children.push(entry)
          return entry.path
        }
        try {
          if (scratch.stat.dev !== plan.parent.stat.dev || !await samePath(plan.tempParent)) throw stagingUnavailable()
          await checkScratch()
          const version = await run(node, ['--version'], scratch.path, environment(scratch.path, scratch.path), signal)
          const nodeVersion = /^v(\d+\.\d+\.\d+)\s*$/u.exec(version.out)?.[1]
          if (version.code !== 0 || !nodeVersion) throw new HarnessError('The bundled Node version could not be checked.', 'CN_NODE_RUNTIME_UNAVAILABLE')
          if (version.sessionTempDir !== undefined) {
            const root = version.sessionTempDir
            if (!isAbsolute(root) || await realpath(dirname(root)) !== plan.tempParent.path) throw stagingUnavailable()
            const path = join(plan.tempParent.path, basename(root))
            if (dirname(path) !== plan.tempParent.path || !await samePath(plan.tempParent)) throw stagingUnavailable()
            const grant = await directory(path)
            const work = await directory(await mkdtemp(join(grant.path, 'dsh-public-node-')))
            session = { grant, work }
            await checkScratch()
          }
          const control = await privateDir('home')
          const temp = await privateDir('temp')
          const store = await privateDir('store')
          const tarballs = await privateDir('tarballs')
          const fetch = await privateDir('fetch')
          const project = await privateDir('project')
          const env = environment(control, temp)
          async function checkScratch() {
            if (!await samePath(plan.tempParent) || !await samePath(scratch)) throw changed()
            if (session) {
              if (!await samePath(session.grant) || !await samePath(session.work)) throw changed()
              await checkConfig(session.work.path, signal)
            }
            for (const child of children) if (!await samePath(child)) throw changed()
            await plan.checkWorkspace()
          }
          await checkScratch()
          const { engines, pnpmVersion: expectedPnpm } = plan.install
          if (engines?.node && !satisfies(nodeVersion, engines.node)) throw runtimeIncompatible('Node')
          if (engines?.pnpm || expectedPnpm) {
            await checkScratch()
            const version = await run(node, ['--import', offlineImport, pnpm, '--version'], control, env, signal)
            const pnpmVersion = /^(\d+\.\d+\.\d+)\s*$/u.exec(version.out)?.[1]
            if (version.code !== 0 || !pnpmVersion) throw new HarnessError(
              'The bundled pnpm version could not be checked.', 'CN_NODE_RUNTIME_UNAVAILABLE',
            )
            if ((expectedPnpm && pnpmVersion !== expectedPnpm) || (engines?.pnpm && !satisfies(pnpmVersion, engines.pnpm))) {
              throw runtimeIncompatible('pnpm')
            }
          }
          const inventories = new Map<string, Awaited<ReturnType<typeof npmInventory>>>()
          let budget = { ...stageLimits }
          for (const pin of plan.install.lock.packages) {
            await checkScratch()
            const cached = await transport.fetchVerified({
              key: 'node:' + pin.name + '@' + pin.version + ':' + pin.sha256, sources: npmSources(pin), bytes: pin.bytes, sha256: pin.sha256,
            }, signal, () => undefined)
            await checkScratch()
            const tarball = join(tarballs, pin.name + '.tgz')
            const copy = await open(tarball, 'wx', 0o600)
            try {
              if (!isAbsolute(cached) || !await readPinned(cached, pin, signal, copy)) throw new HarnessError(
                'The Host cache did not supply the pinned npm tarball.', 'CN_NODE_CACHE_MISMATCH',
              )
            } finally { await copy.close() }
            const inventory = await npmInventory(tarball, pin, budget, signal)
            const edges = plan.install.edges.get(pin.name + '@' + pin.version) ?? {}
            checkPackageManifest(inventory.manifest, pin, edges, nodeVersion)
            inventories.set(pin.name, inventory)
            budget = {
              maxEntries: budget.maxEntries - inventory.maxEntries,
              maxExpandedBytes: budget.maxExpandedBytes - inventory.maxExpandedBytes,
            }
          }
          const flags = ['--offline', '--ignore-scripts', '--store-dir', store]
          const localInputs = new Map([
            ['package.json', plan.install.localManifest],
            ['pnpm-lock.yaml', plan.install.localLock],
            ['pnpm-workspace.yaml', pnpmConfig],
          ])
          for (const cwd of [fetch, project]) {
            await checkScratch()
            for (const [name, content] of localInputs) await writeFile(join(cwd, name), content, { flag: 'wx' })
          }
          async function checkLocalInputs(cwd: string) {
            await checkScratch()
            const names = await readdir(cwd)
            if (names.length !== localInputs.size || names.some(name => !localInputs.has(name))) throw changed()
            for (const [name, expected] of localInputs) {
              const { text } = await checkedContents(join(cwd, name), signal)
              if (text !== expected) throw changed()
            }
          }
          function args(action: readonly string[]) {
            return ['--import', offlineImport, pnpm, ...action, ...flags]
          }
          await checkLocalInputs(fetch)
          const prefetched = await run(node, args(['fetch']), fetch, env, signal)
          if (prefetched.code !== 0) throw new HarnessError('Bundled pnpm could not fetch the pinned local tarballs offline.', 'CN_NODE_FETCH_FAILED')
          await checkLocalInputs(project)
          const installed = await run(node, args(['install', '--frozen-lockfile']), project, env, signal)
          if (installed.code !== 0) throw new HarnessError('Bundled pnpm could not install the verified dependency set offline.', 'CN_NODE_INSTALL_FAILED')
          await checkScratch()
          const output = await directory(await privateDir('delivery', scratch))
          const nodeModules = join(output.path, 'node_modules')
          await mkdir(nodeModules, { mode: 0o700 })
          await installedFiles(join(project, 'node_modules'), inventories, signal, nodeModules)
          await writeFile(join(output.path, 'package.json'), plan.manifest.content, { flag: 'wx', mode: 0o600 })
          await writeFile(join(output.path, 'pnpm-lock.yaml'), plan.lock.content, { flag: 'wx', mode: 0o600 })
          await verifyOutput(output)
          await checkScratch()
          if (!publishDirectory(scratch, output, plan.parent, plan.output)) throw outputExists()
          published = true
          await plan.checkWorkspace()
          await verifyOutput({ ...output, path: plan.output })
          return { node, dir: plan.output }

          async function verifyOutput(output: Directory) {
            if (!await samePath(output) || (await readdir(output.path)).sort().join(',') !== 'node_modules,package.json,pnpm-lock.yaml') throw changed()
            for (const input of [plan.manifest, plan.lock]) {
              const name = input === plan.manifest ? 'package.json' : 'pnpm-lock.yaml'
              const copy = await checkedContents(join(output.path, name), signal)
              if (!copy.content.equals(input.content)) throw changed()
            }
            await installedFiles(join(output.path, 'node_modules'), inventories, signal)
          }
        } finally {
          // The sandbox owns the grant. Only this operation's private children belong to the installer.
          try {
            if (session && await samePath(plan.tempParent) && await samePath(session.grant) && await samePath(session.work)) {
              await rm(session.work.path, { recursive: true, force: true })
            }
          } finally {
            if (await samePath(plan.tempParent) && await samePath(scratch)) await rm(scratch.path, { recursive: true, force: true })
          }
        }
      } catch (cause) {
        if (published) throw new HarnessError(
          'Could not confirm Node project delivery. Check the destination in the previous workspace before retrying.',
          'CN_NODE_DELIVERY_UNCERTAIN', { cause },
        )
        signal.throwIfAborted()
        if (cause instanceof HarnessError) throw cause
        throw accessError(cause)
      }
    },
  }
}

/** Define the Session tool for a fresh pinned pnpm installation.
 * @param check Confirm the call holds current Session approval.
 * @param prepareNode Populate and verify the approved output.
 * @returns A tool yielding the absolute bundled Node and new project paths.
 */
export function npmInstallTool(check: (exec: ToolRunContext) => void, prepareNode: ReturnType<typeof createNodeInstaller>['prepareNode']) {
  return defineTool({
    name: npmInstallName,
    description: 'Install a complete Host-pinned public pnpm dependency tree offline without lifecycle scripts. Read package.json and pnpm-lock.yaml from a local single-project directory and write the verified dependencies and copies of the two files into a new directory. Run the returned Node from the returned directory in a new call.',
    parameters: {
      project: { type: 'string', required: true, description: 'Workspace-relative pnpm project directory. Use . for the workspace root.' },
      output: { type: 'string', required: true, description: 'Unused workspace-relative directory with an existing parent.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          node: { type: 'string', required: true, description: 'Absolute path of the bundled Node executable.' },
          dir: { type: 'string', required: true, description: 'Absolute path of the new verified project directory.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      check(exec)
      return prepareNode(exec, args)
    },
  })
}
