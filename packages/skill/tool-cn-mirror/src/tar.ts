/** Read selected regular files only. Archive paths, links, modes and ownership never reach the filesystem. */
import { createReadStream, createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { Parser } from 'tar'
import type { StageConfig } from './extract.ts'
import type { ExecutablePin } from './store.ts'
import type { Asset } from './types.ts'

function invalid(): HarnessError {
  return new HarnessError('The managed tarball does not match its approved file list or limits.', 'MANAGED_TOOL_ARCHIVE_INVALID')
}

/**
 * Copy pinned executables from an authenticated npm or dugite tarball without running package scripts.
 * @param asset - Fixed archive selection.
 * @param archive - Verified local archive.
 * @param dir - Empty private staging tree with approved subdirectories.
 * @param files - Output paths and the exact sizes to extract.
 * @param limits - Validated Host expansion limits.
 * @param signal - Cancellation for all readers and writers.
 * @returns After the selected streams finish. The caller verifies each file before use.
 */
export async function extractTar(
  asset: Asset, archive: string, dir: string, files: Readonly<Record<string, ExecutablePin>>, limits: StageConfig, signal: AbortSignal,
): Promise<void> {
  // The upstream HTTPS helper is a symlink. Copy its pinned regular target under the HTTPS name instead.
  const ffprobeName = asset.target === 'win32-x64' ? 'ffprobe.exe' : 'ffprobe'
  const selected = asset.id === 'git'
    ? new Map([['./bin/git', 'bin/git'], ['./libexec/git-core/git-remote-http', 'bin/git-remote-https']])
    : new Map([[asset.entry, ffprobeName]])
  const parser = new Parser({ strict: true, maxMetaEntrySize: 64 * 1024, maxDecompressionRatio: 512 })
  const controller = new AbortController()
  const active = AbortSignal.any([signal, controller.signal])
  const input = createReadStream(archive, { signal: active })
  const writes: Promise<void>[] = []
  let entries = 0
  let expanded = 0
  try {
    await new Promise<void>((resolve, reject) => {
      input.on('error', reject)
      parser.on('error', reject)
      parser.on('end', resolve)
      parser.on('entry', (entry: import('tar').ReadEntry) => {
        entries++
        expanded += entry.size
        if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entries > limits.maxEntries || expanded > limits.maxExpandedBytes) {
          reject(invalid())
          return
        }
        const name = selected.get(entry.path)
        if (!name) {
          entry.resume()
          return
        }
        if (entry.type !== 'File' || entry.size !== files[name]?.bytes) {
          reject(invalid())
          return
        }
        selected.delete(entry.path)
        const output = createWriteStream(join(dir, name), { flags: 'wx', mode: 0o600 })
        const writing = pipeline(entry, output, { signal: active })
        writes.push(writing)
        writing.catch(reject)
      })
      input.pipe(parser)
    })
    if (selected.size) throw invalid()
    await Promise.all(writes)
  } finally {
    controller.abort()
    input.destroy()
    await Promise.allSettled(writes)
  }
}
