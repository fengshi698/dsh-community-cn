/** Host-scoped tool preparation, with shared transfers and Session-specific checks. */

import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { targetId } from './catalog.ts'
import { builtinCatalogs, macCommandLineGit } from './builtin.ts'
import { checkedProbeVersion, checkOptional } from './check.ts'
import { executableName, gitArchives, gitFiles, matchesArchive, probeArchives, probeExecutables } from './optional-assets.ts'
import { checkFfmpeg, stage as defaultStage } from './extract.ts'
import type { Stage } from './extract.ts'
import type { Run } from './run.ts'
import { missing, openStore, publish, readCurrent, readInstallation, sameFile } from './store.ts'
import type { CurrentInstallation, ExecutablePin, Installation } from './store.ts'
import type { Transport } from './transport.ts'
import type { Asset, Catalog, Progress, Ready, Target, ToolId } from './types.ts'

/** Local tool request after upstream permission. */
export interface PrepareRequest {
  id: ToolId
  signal: AbortSignal
  notify: (progress: Progress) => void
}

/** Dependencies and authenticated inventory owned by one community Host. */
export interface ToolStoreOptions {
  home: string
  target: Target
  transport: Transport
  /** Selected authenticated catalog. Omit to use the bundled one. */
  catalog?: Catalog
  /** Earlier authenticated entries, if available, for rollback across catalog revisions. */
  retainedAssets?: readonly Asset[]
  /** Executable fingerprints for the trusted inventory. Omit to use the bundled pins. */
  executablePins?: ReadonlyMap<string, ExecutablePin>
  /** Validated staging operation. Omit to use the default archive limits. */
  stage?: Stage
  /** Host PATH for discovering allowed system packages. Omit to snapshot process PATH. */
  systemPath?: string
}

/** Installation and transfer state for a community Host. */
export interface ToolStore {
  /**
   * Prepare a tool using the requesting Session's process capability.
   * @param request - Upstream-approved operation.
   * @param run - Runner bound to the requesting Session and the store allowance.
   * @returns Functionally checked executable with an absolute path.
   */
  prepare(request: PrepareRequest, run: Run): Promise<Ready>
  /**
   * Verify the current managed installation, falling back to the last intact pointer.
   * @param id - Requested tool.
   * @returns Verified managed executable, or undefined if there is none. Starts no subprocess.
   */
  current(id: ToolId): Promise<Ready | undefined>
  /**
   * Check an absolute executable against exact paths verified or being checked by the Host.
   * @param exe - Executable about to dispatch.
   * @returns Whether the path and its file identity match an approved executable.
   */
  isApprovedExecutable(exe: string): boolean
  /**
   * Recheck portable Git dependencies after sandbox setup and immediately before a spawn.
   * @param exe - Absolute executable approved by this store.
   * @param signal - Cancellation for the final integrity check.
   * @returns Environment overrides for this executable only.
   */
  launchEnvironment(this: void, exe: string, signal: AbortSignal): Promise<NodeJS.ProcessEnv>
  /**
   * Cancel this Host's work and wait for outstanding cleanup.
   * @returns When this store no longer owns any in-flight work.
   */
  close(): Promise<void>
}

const builtinPins: ReadonlyMap<string, ExecutablePin> = new Map([
  ['113f7c0b6ea4bbc67005ddb0d8b63ed27a35b01c13c79ea9c459442f627aa4f3', {
    bytes: 52070376, sha256: '591260c945d0eef150e3bf82b0ef988bd36a9cecc18ff05d6679617159f0a95e',
  }],
  ['c5d528e1daa9c17c71d7a600c31e1a0983ca739a20dd014159b2b7431b0b1ea7', {
    bytes: 105423872, sha256: '3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec',
  }],
])

interface Transfer {
  controller: AbortController
  waiters: Set<PrepareRequest['notify']>
  result: Promise<string>
  progress?: Progress
}

interface ToolState {
  root?: Promise<string>
  turn: Promise<void>
}

function report(notify: PrepareRequest['notify'], progress: Progress): void {
  try {
    notify({ ...progress })
  } catch (cause) {
    // A progress subscriber cannot interrupt preparation or another Session's transfer.
    void cause
  }
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal, canCancel = () => true): Promise<T> {
  let aborted: () => void
  return new Promise<T>((resolve, reject) => {
    aborted = () => {
      if (!canCancel()) return
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new DOMException('Managed tool preparation was cancelled.', 'AbortError'))
    }
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
    void promise.then(resolve, reject)
  }).finally(() => { signal.removeEventListener('abort', aborted) })
}

function matchesSelection(installed: CurrentInstallation, sha256: string): boolean {
  return sha256 === installed.activeSha256 || sha256 === installed.asset.sha256
}

function operationError(cause: unknown): HarnessError {
  return new HarnessError('Could not access the managed tool installation. Check free space and retry.', 'MANAGED_TOOL_STORE_FAILED', { cause })
}

function trustedSystemLocation(id: ToolId, target: Target): { directory: string; allowed: string } {
  if (target === 'darwin-arm64') return { directory: '/opt/homebrew/bin', allowed: `/opt/homebrew/Cellar/${id === 'ffprobe' ? 'ffmpeg' : id}/` }
  const drive = /^[a-z]:/iu.exec(process.env.SystemRoot ?? '')?.[0] ?? 'C:'
  const directory = id === 'git' ? join(drive + '\\', 'Program Files', 'Git', 'cmd') : join(drive + '\\', 'Program Files', 'ffmpeg', 'bin')
  return { directory, allowed: directory + '\\' }
}

async function* systemCandidates(id: ToolId, target: Target, systemPath: string): AsyncGenerator<{ exe: string; file: BigIntStats }> {
  if ((target === 'darwin-arm64' ? 'darwin' : 'win32') !== process.platform) return
  const windows = process.platform === 'win32'
  const normalize = (path: string) => windows ? path.toLowerCase() : path
  const { directory, allowed } = trustedSystemLocation(id, target)
  const candidates = !windows && id === 'git' ? [macCommandLineGit] : []
  if (id === 'git' || systemPath.split(delimiter).some(path => isAbsolute(path) && normalize(resolve(path)) === normalize(directory))) {
    candidates.push(join(directory, windows ? `${id}.exe` : id))
  }
  for (const candidate of candidates) {
    const exe = await realpath(candidate).catch((cause: unknown) => {
      if (missing(cause)) return undefined
      throw cause
    })
    const apple = candidate === macCommandLineGit
    if (!exe || (apple ? exe !== candidate : !normalize(exe).startsWith(normalize(allowed)))) continue
    const file = await lstat(exe, { bigint: true }).catch((cause: unknown) => {
      if (missing(cause)) return undefined
      throw cause
    })
    if (!file?.isFile() || (!windows && (!(file.mode & 0o111n) || (file.mode & 0o022n))) || (apple && file.uid !== 0n)) continue
    yield { exe, file }
  }
}

async function checkSystem(id: ToolId, exe: string, run: Run, signal: AbortSignal): Promise<string | undefined> {
  const dir = dirname(exe)
  if (id !== 'git') {
    try {
      if (id === 'ffprobe') return await checkedProbeVersion(exe, dir, run, signal)
      return await checkFfmpeg(exe, dir, run, signal)
    } catch (cause) {
      if (cause instanceof HarnessError && cause.code === 'MANAGED_TOOL_CHECK_FAILED') return undefined
      throw cause
    }
  }
  signal.throwIfAborted()
  const result = await run(exe, ['--version'], dir, {}, signal)
  signal.throwIfAborted()
  if (result.code !== 0) return undefined
  return /^git version ([0-9]+(?:\.[0-9]+)+)\b/mu.exec(result.out)?.[1]
}

/**
 * Create one tool store for the community Host lifetime.
 * @param options - Trusted Host dependencies, settings, and catalog inventory.
 * @returns Tool preparation, verified lookup, and process allowance for this Host.
 */
export function createToolStore(options: ToolStoreOptions): ToolStore {
  const { home, target, transport, stage = defaultStage } = options
  if (!targetId.safeParse(target).success) throw new HarnessError('Unsupported managed tool platform.', 'MANAGED_TOOL_STORE_CONFIG')
  if (!isAbsolute(home)) throw new HarnessError('The managed tool home must be absolute.', 'MANAGED_TOOL_STORE_CONFIG')
  const systemPath = options.systemPath ?? Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
  const activeCatalog = structuredClone(options.catalog ?? builtinCatalogs[target])
  const assets = [...structuredClone([...builtinCatalogs[target].assets, ...(options.retainedAssets ?? [])]), ...activeCatalog.assets]
  const pins = new Map([...builtinPins, ...structuredClone(options.executablePins ?? new Map<string, ExecutablePin>())])
  const git = gitArchives[target]
  const gitPin = gitFiles[target][git.entry]
  if (!gitPin) throw new HarnessError('The Git executable fingerprint is missing.', 'MANAGED_TOOL_STORE_CONFIG')
  pins.set(git.sha256, gitPin)
  pins.set(probeArchives[target].sha256, probeExecutables[target])
  const selected = new Map<ToolId, { asset: Asset; pin: ExecutablePin }>()
  const inventory = new Map<ToolId, Map<string, Asset>>()
  for (const asset of assets) {
    if (asset.target !== target) continue
    if (asset.id !== 'ffmpeg' && !matchesArchive(asset)) {
      throw new HarnessError('No approved extraction layout for this tool archive.', 'MANAGED_TOOL_STORE_CONFIG')
    }
    const entries = inventory.get(asset.id) ?? new Map<string, Asset>()
    entries.set(asset.sha256, asset)
    inventory.set(asset.id, entries)
  }
  for (const asset of activeCatalog.assets) {
    if (asset.target !== target) continue
    const pin = pins.get(asset.sha256)
    if (!pin) {
      throw new HarnessError('The managed catalog lacks an executable fingerprint.', 'MANAGED_TOOL_STORE_CONFIG')
    }
    selected.set(asset.id, { asset, pin })
  }
  const lifetime = new AbortController()
  const states = new Map<ToolId, ToolState>()
  type Allowance = { file: BigIntStats; directory?: string; asset?: Asset }
  const checks = new Map<string, Allowance>()
  const approved = new Map<string, Allowance>()
  const transfers = new Map<string, Transfer>()
  const operations = new Set<Promise<unknown>>()

  function track<T>(promise: Promise<T>): Promise<T> {
    operations.add(promise)
    const remove = () => { operations.delete(promise) }
    void promise.then(remove, remove)
    return promise
  }

  function serial<T>(id: ToolId, signal: AbortSignal, action: (root: string) => Promise<T>): Promise<T> {
    const state = states.get(id) ?? { turn: Promise.resolve() }
    states.set(id, state)
    let started = false
    const work = state.turn.then(async () => {
      signal.throwIfAborted()
      started = true
      state.root ??= openStore(home, target, id)
      let root: string
      try {
        root = await state.root
      } catch (cause) {
        delete state.root
        throw cause
      }
      signal.throwIfAborted()
      return action(root)
    })
    state.turn = work.then(() => undefined, () => undefined)
    return waitFor(track(work), signal, () => !started)
  }

  function download(asset: Asset, signal: AbortSignal, notify: PrepareRequest['notify']): Promise<string> {
    signal.throwIfAborted()
    let transfer = transfers.get(asset.sha256)
    if (!transfer) {
      const controller = new AbortController()
      const created: Transfer = {
        controller, waiters: new Set(),
        result: track(Promise.resolve().then(() => transport.fetchVerified({
          key: asset.sha256, bytes: asset.bytes, sha256: asset.sha256, sources: asset.sources,
          scope: { target, tool: asset.id, resource: 'archive' }, orderedSources: asset.id !== 'ffmpeg',
        }, controller.signal, (progress) => {
          created.progress = progress
          for (const waiter of created.waiters) report(waiter, progress)
        }))),
      }
      transfers.set(asset.sha256, created)
      const remove = () => {
        if (transfers.get(asset.sha256) === created) transfers.delete(asset.sha256)
      }
      void created.result.then(remove, remove)
      transfer = created
    }
    const joined = transfer
    const waiter = (progress: Progress) => { if (!signal.aborted) notify(progress) }
    joined.waiters.add(waiter)
    if (joined.progress) report(waiter, joined.progress)
    return waitFor(joined.result, signal).finally(() => {
      joined.waiters.delete(waiter)
      if (!joined.waiters.size && transfers.get(asset.sha256) === joined) {
        transfers.delete(asset.sha256)
        joined.controller.abort()
      }
    })
  }

  async function remembered(root: string, id: ToolId, signal: AbortSignal): Promise<CurrentInstallation | undefined> {
    const known = inventory.get(id)
    const installed = known && await readCurrent(root, known, pins, signal)
    if (installed) approved.set(installed.ready.exe, installed)
    return installed
  }

  async function checking<T>(exe: string, grant: Allowance, action: () => Promise<T>): Promise<T> {
    checks.set(exe, grant)
    try {
      return await action()
    } finally {
      checks.delete(exe)
    }
  }

  async function checkManaged(installed: Installation, run: Run, signal: AbortSignal): Promise<Ready> {
    const { ready } = installed
    if (ready.id === 'ffmpeg') await checkFfmpeg(ready.exe, dirname(ready.exe), run, signal, ready.version)
    else await checkOptional(installed.asset, ready.exe, run, signal)
    return ready
  }

  async function prepare(request: PrepareRequest, run: Run, signal: AbortSignal): Promise<Ready> {
    const { id, notify } = request
    const selection = selected.get(id)
    const ready = await serial(id, signal, async (root): Promise<Ready | undefined> => {
      const installed = await remembered(root, id, signal)
      if (installed && (!selection || matchesSelection(installed, selection.asset.sha256))) {
        return checkManaged(installed, run, signal)
      }
      if (selection) {
        const { asset, pin } = selection
        const completed = await readInstallation(join(root, asset.sha256), asset, pin, signal)
        if (completed) {
          const exe = completed.ready.exe
          await checking(exe, completed, () => checkManaged(completed, run, signal))
          const promoted = await publish(root, completed, completed, installed, signal)
          approved.set(exe, promoted)
          return promoted.ready
        }
      }
      if (installed) return undefined
      for await (const system of systemCandidates(id, target, systemPath)) {
        const version = await checking(system.exe, system, () => checkSystem(id, system.exe, run, signal))
        if (!version) continue
        approved.set(system.exe, system)
        return { id, exe: system.exe, version, origin: 'system' }
      }
      return undefined
    })
    if (ready) return ready
    if (!selection) throw new HarnessError('No managed archive is available for this tool and platform.', 'MANAGED_TOOL_UNAVAILABLE')
    const { asset, pin } = selection
    const archive = await download(asset, signal, notify)
    return serial(id, signal, async (root) => {
      const previous = await remembered(root, id, signal)
      if (previous && matchesSelection(previous, asset.sha256)) {
        return checkManaged(previous, run, signal)
      }

      const workspace = join(root, `.stage-${randomUUID()}`)
      const directory = join(workspace, 'executable')
      const exe = join(directory, executableName(asset))
      await mkdir(workspace, { mode: 0o700 })
      try {
        await mkdir(directory, { mode: 0o700 })
        report(notify, { phase: 'prepare', bytes: asset.bytes, total: asset.bytes, host: '' })
        let inspected: Installation | undefined
        const guarded: Run = async (path, ...args) => {
          if (path !== exe) throw new HarnessError('The staging executable path is not approved.', 'MANAGED_TOOL_RUN_UNAPPROVED')
          inspected ??= await readInstallation(directory, asset, pin, signal)
          if (!inspected) throw new HarnessError('The staged executable does not match its known fingerprint.', 'MANAGED_TOOL_CHECK_FAILED')
          return checking(exe, inspected, () => run(path, ...args))
        }
        await stage(asset, archive, directory, guarded, signal)
        const staged = await readInstallation(directory, asset, pin, signal)
        if (!inspected || !staged || !sameFile(inspected.file, staged.file)) {
          throw new HarnessError('The staged executable changed or did not pass its checks.', 'MANAGED_TOOL_CHECK_FAILED')
        }
        const existing = await readInstallation(join(root, asset.sha256), asset, pin, signal)
        const installed = await publish(root, staged, existing, previous, signal)
        approved.set(installed.ready.exe, installed)
        return installed.ready
      } finally {
        await rm(workspace, { force: true, recursive: true })
      }
    })
  }

  return {
    prepare(request, run) {
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      const total = selected.get(request.id)?.asset.bytes ?? 0
      return track(prepare(request, run, signal).then((ready) => {
        report(request.notify, { phase: 'ready', bytes: total, total, host: '' })
        return ready
      }).catch((cause: unknown) => {
        report(request.notify, { phase: 'failed', bytes: 0, total, host: '' })
        signal.throwIfAborted()
        throw cause instanceof HarnessError || !(cause instanceof Error && 'code' in cause) ? cause : operationError(cause)
      }))
    },
    current(id) {
      return serial(id, lifetime.signal, async root => (await remembered(root, id, lifetime.signal))?.ready)
    },
    isApprovedExecutable(exe) {
      if (lifetime.signal.aborted) return false
      const known = checks.get(exe) ?? approved.get(exe)
      if (!known) return false
      try {
        return sameFile(known.file, lstatSync(exe, { bigint: true }))
      } catch (cause) {
        if (missing(cause)) return false
        throw operationError(cause)
      }
    },
    async launchEnvironment(exe, signal) {
      const grant = checks.get(exe) ?? approved.get(exe)
      if (!grant || lifetime.signal.aborted) throw new HarnessError('Unapproved tool launch.', 'MANAGED_TOOL_RUN_UNAPPROVED')
      if (grant.asset?.id !== 'git' || !grant.directory) return {}
      const current = await readInstallation(grant.directory, git, gitPin, signal)
      if (!current || !sameFile(grant.file, current.file)) {
        throw new HarnessError('Git dependencies changed before launch.', 'MANAGED_TOOL_RUN_UNAPPROVED')
      }
      const env: NodeJS.ProcessEnv = { GIT_EXEC_PATH: dirname(exe).replaceAll('\\', '/') }
      if (target === 'win32-x64') env.GIT_SSL_CAINFO = join(grant.directory, 'ucrt64/etc/ssl/certs/ca-bundle.crt').replaceAll('\\', '/')
      return env
    },
    async close() {
      lifetime.abort()
      await Promise.allSettled(operations)
    },
  }
}
