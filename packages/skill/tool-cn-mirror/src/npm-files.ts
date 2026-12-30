/** Check local npm tarball contents and export only exact files installed by pnpm. */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { Parser } from 'tar'
import type { StageConfig } from './extract.ts'
import { readPinned } from './store.ts'
import type { NpmFile } from './types.ts'

interface FilePin {
  readonly bytes: number
  readonly sha256: string
}

interface Inventory {
  readonly files: ReadonlyMap<string, FilePin>
  readonly manifest: string
}

const metadataLimit = 64 * 1024
const reserved = /^(?:\.git|\.?git~\d+|node_modules|con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[. ]|$)/iu

/** Identify portable names that cannot alias a parent or a reserved Windows or Git name.
 * @param part A single path component.
 * @returns Whether the name may be used inside an approved workspace or package.
 */
export function portablePart(part: string): boolean {
  return !!part && !/[\u0000-\u001f\u007f:\/\\"<>|?*]|[. ]$/u.test(part) && !reserved.test(part)
}

function archiveFailure(cause?: unknown): HarnessError {
  return new HarnessError('The pinned npm tarball could not be verified as a portable JavaScript package.', 'CN_NODE_ARCHIVE_INVALID', { cause })
}

/** Check the compressed bytes against official npm SRI and inventory regular files.
 * @param path Absolute path to the private copy of the tarball.
 * @param pin Independently verified public tarball pin.
 * @param limits Remaining combined archive entry and expanded size budget.
 * @param signal Cancellation signal for all reads.
 * @returns Package metadata and exact size and digest for each installed file.
 */
export async function npmInventory(path: string, pin: NpmFile, limits: StageConfig, signal: AbortSignal): Promise<Inventory & StageConfig> {
  const bytes = createHash('sha512')
  const parser = new Parser({ strict: true, maxMetaEntrySize: metadataLimit, maxDecompressionRatio: 512 })
  const input = createReadStream(path, { signal, highWaterMark: 32 * 1024 })
  const files = new Map<string, FilePin>()
  const names = new Set<string>()
  let maxEntries = 0
  let maxExpandedBytes = 0
  const manifest: Buffer[] = []
  try {
    await new Promise<void>((resolve, reject) => {
      input.on('error', reject)
      input.on('data', (chunk) => { bytes.update(chunk) })
      parser.on('error', reject)
      parser.on('end', resolve)
      parser.on('entry', (entry: import('tar').ReadEntry) => {
        const path = entry.path.replace(/\/$/u, '')
        const parts = path.split('/')
        const file = parts.slice(1).join('/')
        const folded = file.normalize('NFC').toLowerCase()
        const regular = entry.type === 'File' || entry.type === 'OldFile'
        const directory = entry.type === 'Directory'
        maxEntries++
        maxExpandedBytes += entry.size
        if (parts[0] !== 'package' || (regular && !file) || (!regular && !directory) || names.has(folded)
          || file.length > 1024 || parts.some(part => !portablePart(part))
          || /(?:^|\/)binding\.gyp$|\.(?:node|dll|dylib|so)$/iu.test(file)
          || (file.toLowerCase() === 'package.json' && (file !== 'package.json' || entry.size > metadataLimit))
          || maxEntries > limits.maxEntries || maxExpandedBytes > limits.maxExpandedBytes) {
          reject(archiveFailure())
          return
        }
        names.add(folded)
        if (regular) {
          const hash = createHash('sha256')
          entry.on('data', (chunk: Buffer) => {
            hash.update(chunk)
            if (file === 'package.json') manifest.push(chunk)
          })
          entry.on('end', () => files.set(file, { bytes: entry.size, sha256: hash.digest('hex') }))
        }
        entry.resume()
      })
      input.pipe(parser)
    })
    signal.throwIfAborted()
    if ('sha512-' + bytes.digest('base64') !== pin.integrity || !files.has('package.json')) throw archiveFailure()
    return {
      files, maxEntries, maxExpandedBytes,
      manifest: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(manifest)),
    }
  } catch (cause) {
    signal.throwIfAborted()
    throw archiveFailure(cause)
  } finally {
    input.destroy()
  }
}

function targetChanged(): HarnessError {
  return new HarnessError('The offline npm installation did not match the approved file set.', 'CN_NODE_INSTALL_MISMATCH')
}

async function checkPackage(source: string, files: ReadonlyMap<string, FilePin>, signal: AbortSignal, target?: string): Promise<void> {
  const visited = new Set<string>()
  async function readDirectory(path: string, prefix: string): Promise<void> {
    signal.throwIfAborted()
    if (!((await lstat(path)).isDirectory()) || await realpath(path) !== path) throw targetChanged()
    for (const name of await readdir(path)) {
      const relative = prefix + name
      const file = join(path, name)
      const stat = await lstat(file)
      if (stat.isDirectory()) {
        if (![...files.keys()].some(entry => entry.startsWith(relative + '/'))) throw targetChanged()
        await readDirectory(file, relative + '/')
        continue
      }
      const pin = files.get(relative)
      if (!stat.isFile() || !pin) throw targetChanged()
      visited.add(relative)
      const copyPath = target === undefined ? undefined : join(target, relative)
      if (copyPath === undefined) {
        if (!await readPinned(file, pin, signal)) throw targetChanged()
        continue
      }
      await mkdir(dirname(copyPath), { recursive: true, mode: 0o700 })
      const copy = await open(copyPath, 'wx', 0o600)
      try {
        if (!await readPinned(file, pin, signal, copy)) throw targetChanged()
      } finally { await copy.close() }
    }
  }
  await readDirectory(source, '')
  if (visited.size !== files.size) throw targetChanged()
}

const pnpmMetadata = new Set(['.modules.yaml', '.pnpm', '.pnpm-workspace-state-v1.json'])

/** Validate the hoisted installation against every pin and optionally copy its package files.
 * @param source Installed node_modules directory.
 * @param entries Package archive inventories keyed by the verified package name.
 * @param signal Cancellation signal.
 * @param target Fresh staged node_modules directory for copies, if any.
 */
export async function installedFiles(
  source: string, entries: ReadonlyMap<string, Inventory>, signal: AbortSignal, target?: string,
): Promise<void> {
  if (!(await lstat(source)).isDirectory() || await realpath(source) !== source) throw targetChanged()
  const names = await readdir(source)
  if (names.some(name => !entries.has(name) && (target === undefined || !pnpmMetadata.has(name)))
    || [...entries.keys()].some(name => !names.includes(name))) throw targetChanged()
  for (const [name, inventory] of entries) {
    const destination = target === undefined ? undefined : join(target, name)
    if (destination !== undefined) await mkdir(destination, { mode: 0o700 })
    await checkPackage(join(source, name), inventory.files, signal, destination)
  }
}
