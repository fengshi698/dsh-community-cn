/** Install an independently pinned, complete public Python wheel set in an approved workspace. */

import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rmdir } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { defineTool, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import type { StageConfig } from './extract.ts'
import { invalidLock, lockedRequirements, type LockedFile } from './locked-files.ts'
import { publishDirectory, sameDirectory } from './publish-directory.ts'
import { installWheels, selectWheels, verifyImports } from './python-process.ts'
import { checkPythonTarget, targetChanged } from './python-target.ts'
import type { Run } from './run.ts'
import { missing, sameFile } from './store.ts'
import type { Transport } from './transport.ts'

/** Tool name shared by the Python installer and Session approval. */
export const pipInstallName = 'cn_pip_install'

interface PythonRequest {
  readonly requirements: string
  readonly output: string
}

interface WorkspaceAccess {
  readonly fs: FileSystem
  readonly root: string
  readonly mode: SandboxMode
}

const lockMaxBytes = 64 * 1024

function pathError(): HarnessError {
  return new HarnessError('Use a requirements file and an unused output directory inside the current workspace.', 'CN_PYTHON_PATH_INVALID')
}

function changed(): HarnessError {
  return new HarnessError('The workspace or its Python lock changed after review. Submit a new request.', 'CN_PYTHON_WORKSPACE_CHANGED')
}

function outputExists(): HarnessError {
  return new HarnessError('The Python package directory already exists. Use a new output path.', 'CN_PYTHON_OUTPUT_EXISTS')
}

function accessError(cause: unknown): HarnessError {
  return new HarnessError('Could not read the Python lock or prepare a new package directory. Check the workspace paths and write access.', 'CN_PYTHON_ACCESS', { cause })
}

function localPath(path: string): string {
  const parts = path.split(/[\\/]/u)
  if (path.length > 1024 || parts.some(part => !part || /[\u0000-\u001f\u007f:"<>|?*]|[. ]$/u.test(part)
    || /^(?:\.git|\.?git~\d+)$/iu.test(part)
    || /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[. ]|$)/iu.test(part))) throw pathError()
  return parts.join(sep)
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
}

async function removeEmptyDirectory(path: string): Promise<void> {
  await rmdir(path).catch((cause: unknown) => {
    if (missing(cause) || (cause instanceof Error && 'code' in cause && (cause.code === 'ENOTEMPTY' || cause.code === 'EEXIST'))) return
    throw cause
  })
}

interface Directory {
  readonly path: string
  readonly stat: BigIntStats
}

async function verifiedDirectory(directory: Directory): Promise<boolean> {
  return sameDirectory(directory.stat, await statIfPresent(directory.path)) && await realpath(directory.path) === directory.path
}

async function lockContents(path: string, signal: AbortSignal) {
  const original = await statIfPresent(path)
  if (!original?.isFile()) throw pathError()
  if (original.size > BigInt(lockMaxBytes)) throw invalidLock()
  const handle = await open(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
  try {
    const buffer = Buffer.alloc(lockMaxBytes + 1)
    if (!sameFile(original, await handle.stat({ bigint: true }))) throw changed()
    const { bytesRead } = await handle.read(buffer, 0, Number(original.size) + 1, 0)
    signal.throwIfAborted()
    if (bytesRead !== Number(original.size) || !sameFile(original, await handle.stat({ bigint: true }))
      || !sameFile(original, await lstat(path, { bigint: true }))) throw changed()
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)) }
    catch (cause) {
      if (!(cause instanceof TypeError)) throw cause
      throw invalidLock()
    }
    return { text, original }
  } finally { await handle.close() }
}

function matchRequest(plan: PythonRequest, request: PythonRequest): boolean {
  return request.requirements === plan.requirements && request.output === plan.output
}

/**
 * Scope Python planning and installation to the initiating desktop Session.
 * @param files - Public wheel records maintained by the Host.
 * @param transport - Verified anonymous transport and local file cache.
 * @param workspace - Resolve the current writable policy and local file service.
 * @param runtime - Shared bundled runtime preparation service.
 * @param isolatedRun - Issue a fresh runner limited to the prepared bundled Python executable.
 * @param byteLimit - Maximum combined wheel size accepted for an approved call.
 * @param stageLimits - Maximum archive entries and expanded installation bytes.
 * @returns Approval preparation and the matching isolated install operation.
 */
export function createPythonInstaller(
  files: ReadonlyMap<string, readonly LockedFile[]>, transport: Transport,
  workspace: (exec: ToolExecution) => WorkspaceAccess, runtime: () => WorkspaceRuntime,
  isolatedRun: (exec: ToolRunContext, python: string) => Run, byteLimit: number, stageLimits: StageConfig,
) {
  async function preflight(exec: ToolExecution, request: PythonRequest) {
    const { signal } = exec
    signal.throwIfAborted()
    const { fs, root, mode } = workspace(exec)
    const rootPath = fs.processPath(await fs.resolve(root, { signal }))
    if (!isAbsolute(root) || !isAbsolute(rootPath) || /^[\\/]{2}/u.test(rootPath)) throw pathError()
    const rootDir = { path: rootPath, stat: await lstat(rootPath, { bigint: true }) }
    async function locate(path: string) {
      const absolute = join(rootPath, localPath(path))
      const parent = dirname(absolute)
      if (relative(parent, fs.processPath(await fs.resolve(parent, { cwd: rootPath, signal }))) !== '') throw pathError()
      const stat = await lstat(parent, { bigint: true })
      if (!stat.isDirectory() || await realpath(parent) !== parent) throw pathError()
      return { path: absolute, parent: { path: parent, stat } }
    }
    const output = await locate(request.output)
    if (await statIfPresent(output.path)) throw outputExists()
    const input = await locate(request.requirements)
    const lock = await lockContents(input.path, signal)
    const requirements = lockedRequirements(lock.text, files)
    const bytes = requirements.reduce((size, entry) => size + Math.max(...entry.files.map(file => file.bytes)), 0)
    if (bytes > byteLimit) throw new HarnessError('The Python wheel set exceeds the configured download size limit.', 'CN_PYTHON_TOO_LARGE')
    const options = JSON.stringify(requirements.map(entry => [entry.requirement, entry.files.map(file => file.filename)]))
    if (options.length > 12_000) throw invalidLock()

    function permission() {
      signal.throwIfAborted()
      const current = workspace(exec)
      if (current.root !== root || current.mode !== mode) throw changed()
      return current.fs
    }

    async function checkWorkspace() {
      const currentFs = permission()
      if (currentFs.processPath(await currentFs.resolve(root, { signal })) !== rootPath || !await verifiedDirectory(rootDir)
        || !await verifiedDirectory(input.parent) || !await verifiedDirectory(output.parent)) throw changed()
      const current = await statIfPresent(input.path)
      if (!current || !sameFile(lock.original, current)) throw changed()
      permission()
    }

    await checkWorkspace()
    return { request, output, requirements, options, bytes, checkWorkspace, permission }
  }

  const reviewed = new WeakMap<ToolExecution, Awaited<ReturnType<typeof preflight>>>()
  return {
    async review(this: void, exec: ToolExecution, request: PythonRequest) {
      try {
        const plan = await preflight(exec, request)
        reviewed.set(exec, plan)
        // Long locks remain inspectable through their approved workspace path.
        const identities = [...new Set(plan.requirements.map(entry => entry.identity))]
        const detail = identities.slice(0, 4).join(', ') + (identities.length > 4 ? ` (+${identities.length - 4})` : '')
        const hosts = [...new Set(plan.requirements.flatMap(entry => entry.files.flatMap(file => file.sources.map(source => new URL(source.url).hostname))))].join(', ')
        const en = `Read ${JSON.stringify(request.requirements)} and install ${detail} into a new directory ${JSON.stringify(request.output)}. Up to ${plan.bytes} wheel bytes from ${hosts}.`
        const zh = `读取 ${JSON.stringify(request.requirements)}，将 ${detail} 安装到新目录 ${JSON.stringify(request.output)}。从 ${hosts} 下载的 wheel 不超过 ${plan.bytes} 字节。`
        return { en, zh }
      } catch (cause) {
        exec.signal.throwIfAborted()
        if (cause instanceof HarnessError) throw cause
        throw accessError(cause)
      }
    },
    async preparePython(this: void, exec: ToolRunContext, request: PythonRequest): Promise<{ python: string; packages: string }> {
      const { signal } = exec
      const pending = reviewed.get(exec)
      reviewed.delete(exec)
      if (!pending || !matchRequest(pending.request, request)) throw changed()
      const plan = pending
      let published: Directory | undefined
      let digest: string
      try {
        await plan.checkWorkspace()
        if (await statIfPresent(plan.output.path)) throw outputExists()
        const bundled = await runtime().ensure()
        const run = isolatedRun(exec, bundled.python)
        await plan.checkWorkspace()
        const stagePath = await mkdtemp(join(plan.output.parent.path, '.dsh-python-'))
        const stage = { path: stagePath, stat: await lstat(stagePath, { bigint: true }) }
        const directories: Directory[] = []
        async function privateDirectory(name: string) {
          const path = join(stagePath, name)
          await mkdir(path, { mode: 0o700 })
          const entry = { path, stat: await lstat(path, { bigint: true }) }
          directories.push(entry)
          return entry
        }
        try {
          const control = await privateDirectory('control')
          const target = await privateDirectory('packages')
          const systemRoot = process.platform === 'win32' && /^[a-z]:\\Windows$/iu.test(process.env.SystemRoot ?? '') ? process.env.SystemRoot : undefined
          const env = {
            ...(systemRoot ? { SystemRoot: systemRoot, Path: join(systemRoot, 'System32') } : {}),
            ...(process.platform === 'darwin' ? { PATH: '/usr/bin' } : {}),
            HOME: control.path, USERPROFILE: control.path, XDG_CONFIG_HOME: control.path,
            APPDATA: control.path, LOCALAPPDATA: control.path,
            ...(process.platform === 'darwin' ? { TMPDIR: '/private/tmp' } : { TEMP: tmpdir(), TMP: tmpdir() }),
            PIP_CONFIG_FILE: devNull,
          }
          async function checkStage() {
            await plan.checkWorkspace()
            if (!await verifiedDirectory(stage)) throw changed()
            for (const directory of directories) if (!await verifiedDirectory(directory)) throw changed()
            plan.permission()
          }
          async function python(script: string, ...args: string[]) {
            await checkStage()
            return run(bundled.python, ['-I', '-S', '-B', '-c', script, ...args], control.path, env, signal)
          }
          const selection = await python(selectWheels, bundled.pythonPackages, plan.options)
          if (selection.code !== 0) throw new HarnessError(
            'No compatible wheel selection satisfies this lock and its environment markers for bundled Python.', 'CN_PYTHON_WHEEL_INCOMPATIBLE',
          )
          const choices: unknown = JSON.parse(selection.out)
          if (!Array.isArray(choices) || choices.length !== plan.requirements.length) throw changed()
          const active = plan.requirements.flatMap((entry, i) => {
            if (choices[i] === null) return []
            const file = entry.files.find(candidate => candidate.filename === choices[i])
            if (!file) throw changed()
            return [{ ...entry, file }]
          })
          if (new Set(active.map(entry => entry.identity.split('==')[0])).size !== active.length) throw invalidLock()
          const locked = []
          for (const { file, requirement } of active) {
            await checkStage()
            const cached = await transport.fetchVerified({
              ...file, key: `python:${file.filename}:${file.sha256}`, wheelFilename: file.filename,
            }, signal, () => undefined)
            if (!isAbsolute(cached) || basename(cached) !== file.filename) throw new HarnessError(
              'The managed wheel cache did not supply the pinned wheel filename.', 'CN_PYTHON_WHEEL_MISMATCH',
            )
            locked.push([requirement, cached, file.bytes, file.sha256, file.version])
          }
          const installArgs = JSON.stringify([locked, stageLimits])
          if (installArgs.length > 12_000) throw invalidLock()
          if (locked.length > 0) {
            const install = await python(installWheels, bundled.pythonPackages, target.path, installArgs)
            if (install.code !== 0) throw new HarnessError(
              'Bundled pip could not install the full wheel set offline. Check every active dependency has a compatible, hashed wheel.', 'CN_PYTHON_INSTALL_FAILED',
            )
          }
          const verify = await python(verifyImports, target.path, installArgs, bundled.pythonPackages)
          if (verify.code === 5) throw targetChanged()
          if (verify.code !== 0) throw new HarnessError('Could not import the pinned packages from the new target.', 'CN_PYTHON_IMPORT_FAILED')
          const recorded = /(?:^|\r?\n)DSH-PYTHON-TARGET:([a-f0-9]{64})\s*$/u.exec(verify.out)?.[1]
          if (!recorded) throw targetChanged()
          digest = recorded
          await checkStage()
          plan.permission()
          checkPythonTarget(target.path, digest, stageLimits)
          if (!publishDirectory(stage, target, plan.output.parent, plan.output.path)) throw outputExists()
          published = { path: plan.output.path, stat: target.stat }
        } finally {
          if (await verifiedDirectory(plan.output.parent) && await verifiedDirectory(stage)) {
            // Partial installations may contain concurrent files. Remove only empty directories.
            for (const directory of directories.reverse()) {
              if (await verifiedDirectory(directory)) await removeEmptyDirectory(directory.path)
            }
            await removeEmptyDirectory(stagePath)
          }
        }
        await plan.checkWorkspace()
        if (!await verifiedDirectory(published)) throw changed()
        plan.permission()
        checkPythonTarget(published.path, digest, stageLimits)
        return { python: bundled.python, packages: published.path }
      } catch (cause) {
        if (published) throw new HarnessError(
          'Could not confirm Python package delivery. A package directory may remain in the previous workspace. Check it before retrying.',
          'CN_PYTHON_DELIVERY_UNCERTAIN', { cause },
        )
        signal.throwIfAborted()
        if (cause instanceof HarnessError) throw cause
        throw accessError(cause)
      }
    },
  }
}

/**
 * Define the model-facing install tool for the local community Desktop Session.
 * @param check - Confirm the tool call still holds its Session approval.
 * @param preparePython - Install and validate the authorized wheel set.
 * @returns The native tool returning absolute Python and package paths after verification.
 */
export function pipInstallTool(check: (exec: ToolRunContext) => void, preparePython: ReturnType<typeof createPythonInstaller>['preparePython']) {
  return defineTool({
    name: pipInstallName,
    description: 'Install a complete set of Host-pinned public wheels with the bundled Python. Use a workspace requirements file with exact versions and SHA-256 hashes. Save the packages in a new directory and import-check them. Use the returned Python with the returned packages directory on sys.path in a new call.',
    parameters: {
      requirements: { type: 'string', required: true, description: 'Workspace-relative UTF-8 requirements file with exact versions and SHA-256 wheel hashes.' },
      output: { type: 'string', required: true, description: 'Unused workspace-relative package directory with an existing parent.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          python: { type: 'string', required: true, description: 'Absolute path of the bundled Python executable.' },
          packages: { type: 'string', required: true, description: 'Absolute path of the new verified package directory.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      check(exec)
      return preparePython(exec, args)
    },
  })
}
