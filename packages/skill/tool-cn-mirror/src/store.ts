/** Filesystem transactions for verified, content-addressed managed executables. */

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import { targetId, toolId } from './catalog.ts'
import { executableName, gitFiles } from './optional-assets.ts'
import type { Asset, Ready, Target } from './types.ts'

/** Expected length and digest from the authenticated build or catalog. */
export interface ExecutablePin {
  readonly bytes: number
  readonly sha256: string
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const pointerSchema = z.strictObject({ active: digest, previous: digest.optional() })
const temporary = /^(?:\.stage-|\.current-)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const readFlags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)

/** A verified path and the file identity checked in that read. */
export interface Installation {
  readonly directory: string
  readonly asset: Asset
  readonly ready: Ready
  readonly file: BigIntStats
}

/** A verified installation and the active archive digest recorded before recovery. */
export interface CurrentInstallation extends Installation {
  readonly activeSha256: string
}

/**
 * Identify a missing path without hiding other filesystem failures.
 * @param cause - Filesystem failure.
 * @returns Whether the path or a parent does not exist.
 */
export function missing(cause: unknown): boolean {
  return cause instanceof Error && 'code' in cause && cause.code === 'ENOENT'
}

/**
 * Stat a path without following symlinks, returning `undefined` when missing.
 * @param path - Target filesystem path.
 * @returns `BigIntStats` when present, or `undefined` on `ENOENT`.
 */
export function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
}

/**
 * Remove an empty staging directory, ignoring missing or non-empty states.
 * @param path - Staging directory path.
 */
export async function removeEmptyDirectory(path: string): Promise<void> {
  await rmdir(path).catch((cause: unknown) => {
    if (missing(cause) || (cause instanceof Error && 'code' in cause && (cause.code === 'ENOTEMPTY' || cause.code === 'EEXIST'))) {
      return
    }
    throw cause
  })
}

/**
 * Compare a regular file with its identity at an earlier verification.
 * @param left - Earlier file stat.
 * @param right - Current file stat.
 * @returns Whether the file and its recorded changes match.
 */
export function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return right.isFile() && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mode === right.mode
    && left.ctimeNs === right.ctimeNs && left.mtimeNs === right.mtimeNs
}

/**
 * Verify a regular file against a trusted length and digest, optionally streaming into a private staging file.
 * @param path - Source file path. Final path symlinks are rejected.
 * @param pin - Trusted byte count and SHA-256.
 * @param signal - Cancellation of the read and copy.
 * @param copy - Optional newly created writable file. Its owner discards partial bytes on failure.
 * @returns The verified source identity, or undefined if the file is absent, changed, or unverified.
 */
export async function readPinned(
  path: string, pin: ExecutablePin, signal: AbortSignal, copy?: FileHandle,
): Promise<BigIntStats | undefined> {
  signal.throwIfAborted()
  const original = await lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
  if (!original?.isFile() || original.size !== BigInt(pin.bytes)) return undefined
  const file = await open(path, readFlags)
  try {
    if (!sameFile(original, await file.stat({ bigint: true }))) return undefined
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of file.createReadStream({ autoClose: false, signal }) as AsyncIterable<Buffer>) {
      signal.throwIfAborted()
      bytes += chunk.length
      if (bytes > pin.bytes) return undefined
      hash.update(chunk)
      if (copy) await copy.writeFile(chunk)
    }
    signal.throwIfAborted()
    if (bytes !== pin.bytes || hash.digest('hex') !== pin.sha256) return undefined
    if (sameFile(original, await file.stat({ bigint: true })) && sameFile(original, await lstat(path, { bigint: true }))) return original
    return undefined
  } finally {
    await file.close()
  }
}

function privateDirectory(info: BigIntStats): boolean {
  return info.isDirectory() && (process.platform === 'win32'
    || (Number(info.uid) === process.getuid?.() && !(info.mode & 0o022n)))
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((cause: unknown) => {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'EEXIST')) throw cause
  })
  if (!privateDirectory(await lstat(path, { bigint: true }))) {
    throw new HarnessError('Managed tools require a private Host directory.', 'MANAGED_TOOL_STORE_FAILED')
  }
}

async function syncFile(path: string): Promise<void> {
  const file = await open(path, 'r+')
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const dir = await open(path, 'r')
  try {
    await dir.sync()
  } finally {
    await dir.close()
  }
}

/**
 * Open and clean the tool's private directories on first use by this Host.
 * @param home - Absolute community Host home.
 * @param target - Host platform and architecture.
 * @param id - Tool identifier.
 * @returns Directory containing the tool's versions and current pointer.
 */
export async function openStore(home: string, target: Target, id: Asset['id']): Promise<string> {
  if (!toolId.safeParse(id).success || !targetId.safeParse(target).success) {
    throw new HarnessError('Invalid managed tool or platform.', 'MANAGED_TOOL_STORE_CONFIG')
  }
  await mkdir(home, { mode: 0o700, recursive: true })
  const tools = join(home, 'tools')
  const platform = join(tools, target)
  const root = join(platform, id)
  for (const dir of [tools, platform, root]) await ensureDirectory(dir)
  for (const name of await readdir(root)) {
    if (temporary.test(name)) await rm(join(root, name), { recursive: true, force: true })
  }
  return root
}

// Git can load neighboring libraries and launch helpers, so reject any unpinned directory entry.
async function readGitTree(root: string, asset: Asset, signal: AbortSignal): Promise<BigIntStats | undefined> {
  const files = gitFiles[asset.target]
  const remaining = new Set(Object.keys(files))
  const directories = new Set([''])
  for (const name of remaining) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'))
  }
  let executable: BigIntStats | undefined
  for (const dir of directories) {
    signal.throwIfAborted()
    const parent = join(root, dir)
    if (!privateDirectory(await lstat(parent, { bigint: true }))) return
    for (const child of await readdir(parent, { withFileTypes: true })) {
      const name = dir ? dir + '/' + child.name : child.name
      if (child.isDirectory() && directories.has(name)) continue
      const pin = files[name]
      if (!child.isFile() || !pin || !remaining.delete(name)) return
      const file = await readPinned(join(root, name), pin, signal)
      if (!file || file.nlink !== 1n || (process.platform !== 'win32' && (file.mode & 0o022n))) return
      if (process.platform !== 'win32' && asset.target === 'darwin-arm64' && !(file.mode & 0o100n)) return
      if (name === asset.entry) executable = file
    }
  }
  if (!remaining.size) return executable
}

/**
 * Verify a managed executable inside an application-owned directory.
 * @param directory - Directory for a staged or installed binary.
 * @param asset - Trusted archive entry that identifies the binary.
 * @param pin - Expected executable bytes.
 * @param signal - Cancellation for integrity checking.
 * @returns The verified installation, if intact.
 */
export async function readInstallation(
  directory: string, asset: Asset, pin: ExecutablePin, signal: AbortSignal,
): Promise<Installation | undefined> {
  const info = await lstat(directory, { bigint: true }).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
  if (!info || !privateDirectory(info)) return undefined
  const exe = join(directory, executableName(asset))
  const file = asset.id === 'git' ? await readGitTree(directory, asset, signal).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  }) : await readPinned(exe, pin, signal)
  if (!file || (process.platform !== 'win32' && (file.mode & 0o777n) !== 0o700n)) return undefined
  return { directory, asset, file, ready: { id: asset.id, exe, version: asset.version, origin: 'managed' } }
}

/**
 * Read the installed active version or its intact predecessor. The pointer records
 * only catalog digests, so it cannot introduce an executable or set its version.
 * @param root - Open Host tool directory.
 * @param trusted - Archives authenticated for this tool and target.
 * @param pins - Expected executable bytes indexed by archive digest.
 * @param signal - Cancellation for integrity checking.
 * @returns Verified installation and the digest recorded in the active pointer slot.
 */
export async function readCurrent(
  root: string, trusted: ReadonlyMap<string, Asset>, pins: ReadonlyMap<string, ExecutablePin>, signal: AbortSignal,
): Promise<CurrentInstallation | undefined> {
  const path = join(root, 'current.json')
  const info = await lstat(path).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
  // The two SHA-256 digests, field names, and punctuation fit under this format limit.
  if (!info?.isFile() || info.size > 512) return undefined
  const file = await open(path, readFlags)
  let pointer: unknown
  try {
    const buffer = Buffer.alloc(513)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead === buffer.length) return undefined
    try {
      pointer = JSON.parse(buffer.toString('utf8', 0, bytesRead))
    } catch (cause) {
      if (cause instanceof SyntaxError) return undefined
      throw cause
    }
  } finally {
    await file.close()
  }
  const parsed = pointerSchema.safeParse(pointer)
  if (!parsed.success) return undefined
  const { active, previous } = parsed.data
  for (const sha256 of [active, previous]) {
    if (!sha256) continue
    const asset = trusted.get(sha256)
    const pin = pins.get(sha256)
    if (!asset || !pin) continue
    const found = await readInstallation(join(root, sha256), asset, pin, signal)
    if (found) return { ...found, activeSha256: active }
  }
}

/**
 * Publish the verified directory and then replace the active pointer atomically.
 * @param root - Open Host tool directory, with exclusive activation held by the caller.
 * @param staged - Functionally checked staging installation.
 * @param existing - Verified installation already at the same digest, if present.
 * @param previous - Last recoverable installation, if present.
 * @param signal - Cancellation up to the pointer replacement.
 * @returns Newly active installation, which may reuse a previously verified directory.
 */
export async function publish(
  root: string, staged: Installation, existing: Installation | undefined, previous: Installation | undefined, signal: AbortSignal,
): Promise<Installation> {
  const { asset, ready } = staged
  signal.throwIfAborted()
  const active = asset.sha256
  const directory = join(root, active)
  const destination = join(directory, executableName(asset))
  if (previous?.asset.sha256 === active && existing) return existing
  if (!existing) {
    const stageDirectory = staged.directory
    await syncFile(ready.exe)
    await syncDirectory(stageDirectory)
    signal.throwIfAborted()
    await rm(directory, { force: true, recursive: true })
    await rename(stageDirectory, directory)
    await syncDirectory(root)
  }
  const file = await lstat(destination, { bigint: true })
  if (!sameFile(existing?.file ?? staged.file, file)) {
    throw new HarnessError('The checked executable changed during activation.', 'MANAGED_TOOL_STORE_FAILED')
  }
  const installed = { directory, asset, ready: { ...ready, exe: destination }, file }
  const pending = join(root, `.current-${randomUUID()}`)
  const pointer = await open(pending, 'wx', 0o600)
  try {
    try {
      await pointer.writeFile(JSON.stringify({ active, previous: previous?.asset.sha256 }) + '\n')
      await pointer.sync()
    } finally {
      await pointer.close()
    }
    signal.throwIfAborted()
    await rename(pending, join(root, 'current.json'))
  } finally {
    await rm(pending, { force: true })
  }
  await syncDirectory(root)
  return installed
}
