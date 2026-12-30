/** Stage approved executables from verified wheels, ZIP archives and tarballs. */

import { chmod, lstat, mkdir, open, readdir, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { HarnessError } from '@deepseek-ai/dsh-error'
import Schema from '@deepseek-ai/schemastery'
import { openPromise } from 'yauzl'
import type { Entry, ZipFile } from 'yauzl'
import { checkOptional } from './check.ts'
import { executableName, gitFiles, matchesArchive, probeExecutables } from './optional-assets.ts'
import { readPinned, type ExecutablePin } from './store.ts'
import { extractTar } from './tar.ts'
import type { Run } from './run.ts'
import { preserveSourceMark } from './source-mark.ts'
import type { Asset, Ready, Target } from './types.ts'

/** Validated Host limits for archive entries and total expanded bytes. */
export interface StageConfig {
  /** Maximum entries accepted in one archive. */
  readonly maxEntries: number
  /** Maximum total expanded bytes across the archive. */
  readonly maxExpandedBytes: number
}

/** Loader settings for the archive limits, within the managed archive formats' supported bounds. */
export const stageConfig: Schema<Partial<StageConfig>, StageConfig> = Schema.object({
  maxEntries: Schema.number().step(1).min(1).max(2_048).default(2_048),
  maxExpandedBytes: Schema.number().step(1).min(1).max(512 * 1024 ** 2).default(512 * 1024 ** 2),
})

const component = /^[A-Za-z0-9_.+-]+$/u
const device = /^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/iu
function invalidArchive(message: string, cause?: unknown): HarnessError {
  return new HarnessError(message, 'MANAGED_TOOL_ARCHIVE_INVALID', { cause })
}

interface ZipPath {
  name: string
  directory: boolean
  explicit: boolean
}

function registerPath(paths: Map<string, ZipPath>, name: string, directory: boolean): void {
  const parts = name.split('/')
  if (name.length > 512 || parts.length > 32) throw invalidArchive('A tool archive entry has an oversized path.')
  let fullName = ''
  for (const [index, part] of parts.entries()) {
    if (part.length > 255 || !component.test(part) || part.endsWith('.') || device.test(part)) {
      throw invalidArchive('A tool archive entry has an unsafe path.')
    }
    fullName = index === 0 ? part : `${fullName}/${part}`
    const key = fullName.toLowerCase()
    const explicit = index === parts.length - 1
    const isDirectory = !explicit || directory
    const previous = paths.get(key)
    if (previous && (previous.name !== fullName || previous.directory !== isDirectory || (previous.explicit && explicit))) {
      throw invalidArchive('Tool archive paths collide.')
    }
    if (explicit || previous === undefined) paths.set(key, { name: fullName, directory: isDirectory, explicit })
  }
}

async function approvedEntries(
  zip: ZipFile, approved: ReadonlySet<string>, config: StageConfig, signal: AbortSignal,
): Promise<Map<string, Entry>> {
  if (zip.entryCount > config.maxEntries) throw invalidArchive('The tool archive contains too many entries.')
  const paths = new Map<string, ZipPath>()
  let expandedSize = 0
  const selected = new Map<string, Entry>()
  for await (const entry of zip.eachEntry()) {
    signal.throwIfAborted()
    const name = entry.fileName
    const directory = name.endsWith('/')
    const attributes = entry.externalFileAttributes
    const type = (attributes >>> 16) & 0o170000
    // The DOS attribute word can mark a reparse point or volume label.
    if ((attributes & 0x0408) !== 0
      || ((attributes & 0x0010) !== 0 && !directory)
      || (type !== 0 && type !== (directory ? 0o040000 : 0o100000))
      || entry.extraFields.some(field => field.id === 0x000d || field.id === 0x756e)) {
      throw invalidArchive('A tool archive entry is a link, device, or other unsupported file type.')
    }
    registerPath(paths, directory ? name.slice(0, -1) : name, directory)
    if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) {
      throw invalidArchive('A tool archive entry has an invalid byte count.')
    }
    expandedSize += entry.uncompressedSize
    if (expandedSize > config.maxExpandedBytes) throw invalidArchive('The tool archive exceeds the expanded byte limit.')
    if (approved.has(name) && !directory && entry.canDecodeFileData() && entry.uncompressedSize > 0) selected.set(name, entry)
  }
  if (selected.size !== approved.size) throw invalidArchive('An approved file is missing from the tool archive.')
  return selected
}

function verifyBytes(entry: Entry): Transform {
  let expanded = 0
  let checksum = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      expanded += chunk.length
      if (expanded > entry.uncompressedSize) {
        callback(invalidArchive('The executable exceeds its declared byte count.'))
        return
      }
      checksum = crc32(chunk, checksum)
      callback(null, chunk)
    },
    flush(callback) {
      if (expanded !== entry.uncompressedSize || checksum !== entry.crc32) {
        callback(invalidArchive('The executable does not match its ZIP byte count or checksum.'))
        return
      }
      callback()
    },
  })
}

async function validateExecutable(exe: string, target: Target, byteCount: number): Promise<void> {
  const file = await open(exe, 'r')
  try {
    const header = Buffer.alloc(64)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    if (target === 'darwin-arm64' && bytesRead >= 32 && header.readUInt32LE() === 0xfeedfacf
      && header.readUInt32LE(4) === 0x0100000c && header.readUInt32LE(12) === 2) return
    if (target === 'win32-x64' && bytesRead === header.length && header.readUInt16LE() === 0x5a4d) {
      const offset = header.readUInt32LE(0x3c)
      const pe = Buffer.alloc(26)
      if (offset >= header.length && offset <= byteCount - pe.length) {
        const read = await file.read(pe, 0, pe.length, offset)
        const flags = pe.readUInt16LE(22)
        const optionalHeaderSize = pe.readUInt16LE(20)
        if (read.bytesRead === pe.length && pe.readUInt32LE() === 0x00004550 && pe.readUInt16LE(4) === 0x8664
          && (flags & 0x2002) === 0x0002 && optionalHeaderSize >= 2 && offset + 24 + optionalHeaderSize <= byteCount
          && pe.readUInt16LE(24) === 0x020b) return
      }
    }
    throw invalidArchive('The executable header does not match the managed target platform and CPU.')
  } finally {
    await file.close()
  }
}

/**
 * Check the version and process a synthetic frame using the caller's Session runner.
 * @param exe - Approved absolute FFmpeg path.
 * @param dir - Working directory for the checks.
 * @param run - Policy-bound process capability.
 * @param signal - Cancellation for both checks.
 * @param expected - Pinned version, or undefined for a system installation.
 * @returns Version reported by the checked executable.
 */
export async function checkFfmpeg(exe: string, dir: string, run: Run, signal: AbortSignal, expected?: string): Promise<string> {
  signal.throwIfAborted()
  const version = await run(exe, ['-version'], dir, {}, signal)
  signal.throwIfAborted()
  const reported = /^ffmpeg version n?([0-9]+(?:\.[0-9]+)+)(?=[\s-]|$)/mu.exec(version.out)?.[1]
  if (version.code !== 0 || !reported || (expected !== undefined && reported !== expected)) {
    throw new HarnessError(`FFmpeg did not report the pinned version (${version.code}).`, 'MANAGED_TOOL_CHECK_FAILED')
  }
  const smoke = await run(exe, [
    '-nostdin', '-hide_banner', '-v', 'error', '-xerror', '-f', 'lavfi', '-i', 'color=s=16x16:r=1',
    '-frames:v', '1', '-f', 'null', '-',
  ], dir, {}, signal)
  signal.throwIfAborted()
  if (smoke.code !== 0) throw new HarnessError(`FFmpeg could not process a synthetic frame (${smoke.code}).`, 'MANAGED_TOOL_CHECK_FAILED')
  return reported
}

async function validateStageDirectory(dir: string): Promise<void> {
  try {
    const info = await lstat(dir)
    if (info.isDirectory() && (process.platform === 'win32' || (info.mode & 0o022) === 0) && (await readdir(dir)).length === 0) return
  } catch (cause) {
    throw new HarnessError('Could not access the managed staging directory.', 'MANAGED_TOOL_STAGE_FAILED', { cause })
  }
  throw new HarnessError('The managed staging directory must be a private, empty directory.', 'MANAGED_TOOL_STAGE_FAILED')
}

async function extractZip(
  asset: Asset, archive: string, dir: string, files: Readonly<Record<string, ExecutablePin>>, config: StageConfig, signal: AbortSignal,
): Promise<void> {
  const zip = await openPromise(archive, { lazyEntries: true, autoClose: false, strictFileNames: true })
  try {
    const paths = new Set(asset.id === 'git' ? Object.keys(files) : [asset.entry])
    const entries = await approvedEntries(zip, paths, config, signal)
    for (const [path, entry] of entries) {
      const name = asset.id === 'git' ? path : executableName(asset)
      const local = await zip.readLocalFileHeaderPromise(entry)
      if (!local.fileName.equals(entry.fileNameRaw) || local.compressionMethod !== entry.compressionMethod
        || local.generalPurposeBitFlag !== entry.generalPurposeBitFlag
        || (asset.id === 'git' && files[name]?.bytes !== entry.uncompressedSize)) {
        throw invalidArchive('The tool archive has inconsistent ZIP headers or file sizes.')
      }
      signal.throwIfAborted()
      const dest = join(dir, name)
      const output = await open(dest, 'wx', 0o600).catch((cause: unknown) => {
        throw new HarnessError('Could not create the managed staging file.', 'MANAGED_TOOL_STAGE_FAILED', { cause })
      })
      try {
        const input = await zip.openReadStreamPromise(entry)
        await pipeline(input, verifyBytes(entry), output.createWriteStream(), { signal })
      } finally {
        await output.close()
      }
      if (asset.id === 'ffmpeg') await validateExecutable(dest, asset.target, entry.uncompressedSize)
    }
  } finally {
    zip.close()
  }
}

async function unpack(
  asset: Asset, archive: string, dir: string, config: StageConfig, signal: AbortSignal,
): Promise<void> {
  if (!(await lstat(archive)).isFile()) throw invalidArchive('The verified tool archive must be a regular file.')
  if (asset.id === 'ffmpeg') {
    await extractZip(asset, archive, dir, {}, config, signal)
    const exe = join(dir, executableName(asset))
    await preserveSourceMark(archive, exe)
    if (process.platform !== 'win32') await chmod(exe, 0o700)
    return
  }
  if (!matchesArchive(asset) || !await readPinned(archive, asset, signal)) {
    throw invalidArchive('The tool archive does not match the bundled release.')
  }
  const files = asset.id === 'git' ? gitFiles[asset.target] : { [executableName(asset)]: probeExecutables[asset.target] }
  const parents = new Set(Object.keys(files).map(name => dirname(join(dir, name))))
  for (const parent of parents) await mkdir(parent, { recursive: true, mode: 0o700 })
  if (asset.id === 'git' && asset.target === 'win32-x64') await extractZip(asset, archive, dir, files, config, signal)
  else await extractTar(asset, archive, dir, files, config, signal)
  for (const [name, pin] of Object.entries(files)) {
    const dest = join(dir, name)
    if (!await readPinned(dest, pin, signal)) throw invalidArchive('An extracted tool file failed verification.')
    if (asset.target === 'darwin-arm64' || name.endsWith('.exe')) {
      await validateExecutable(dest, asset.target, pin.bytes)
      if (process.platform !== 'win32') await chmod(dest, 0o700)
    }
    await preserveSourceMark(archive, dest)
  }
}

/**
 * Verify and stage a tool in a fresh private directory owned by the caller.
 * @param asset - Approved inventory entry for the execution target.
 * @param archive - Verified regular file in the download cache.
 * @param dir - Empty absolute staging directory.
 * @param run - Policy-bound process capability for the approved executable.
 * @param signal - Cancellation of extraction and checks.
 * @returns A candidate ready for publication after the caller rechecks its identity.
 */
export type Stage = (asset: Asset, archive: string, dir: string, run: Run, signal: AbortSignal) => Promise<Ready>

/**
 * Create an executable staging function with explicit Host limits.
 * @param config - Validated archive extraction settings.
 * @returns Staging function to run before publishing an installation.
 */
export function createStage(config: StageConfig): Stage {
  return async (asset, archive, dir, run, signal) => {
    signal.throwIfAborted()
    if (asset.check !== asset.id || asset.requires.length) throw invalidArchive('Unsupported managed tool archive.')
    if (!isAbsolute(dir)) throw new HarnessError('A managed staging directory must be absolute.', 'MANAGED_TOOL_STAGE_FAILED')
    await validateStageDirectory(dir)
    const exe = join(dir, executableName(asset))
    try {
      try {
        await unpack(asset, archive, dir, config, signal)
      } catch (cause) {
        signal.throwIfAborted()
        if (cause instanceof HarnessError) throw cause
        throw invalidArchive('Could not validate and extract the managed archive.', cause)
      }
      if (asset.id === 'ffmpeg') await checkFfmpeg(exe, dir, run, signal, asset.version)
      else await checkOptional(asset, exe, run, signal)
      return { id: asset.id, exe, version: asset.version, origin: 'managed' }
    } catch (cause) {
      // The caller owns and discards the entire workspace, including any partially written helper files.
      if (asset.id !== 'git') await rm(exe, { force: true })
      throw cause
    }
  }
}

/** Stage one managed executable using the default archive limits. */
export const stage: Stage = createStage(stageConfig({}))
