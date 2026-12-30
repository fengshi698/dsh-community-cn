/** Compare the installed tree with the subprocess's archive-verified content before and after publication. */

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { StageConfig } from './extract.ts'
import { sameDirectory } from './publish-directory.ts'
import { sameFile } from './store.ts'

/**
 * Report concurrent changes to the staged Python target.
 * @param cause - Underlying filesystem failure, if any.
 * @returns An error that keeps the private stage available for inspection.
 */
export function targetChanged(cause?: unknown): HarnessError {
  return new HarnessError(
    'The staged Python packages differ from the verified wheels. The staging directory was preserved for inspection.',
    'CN_PYTHON_TARGET_CHANGED', { cause },
  )
}

const fileFlags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)

/**
 * Verify a bounded tree of ordinary directories and single-link files against the digest returned by bundled Python.
 * @param root - The candidate package directory.
 * @param digest - Digest calculated after matching every installed file to the verified wheels and pip metadata.
 * @param limits - Maximum entries and total bytes in the accepted installed tree.
 * @throws If any file or directory changed or the final digest differs.
 */
export function checkPythonTarget(root: string, digest: string, limits: StageConfig): void {
  const tree = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  let entries = 0
  let bytes = 0n
  function visit(path: string, prefix: string) {
    const directory = lstatSync(path, { bigint: true })
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw targetChanged()
    const names = readdirSync(path, { encoding: 'buffer' }).sort((left, right) => Buffer.compare(left, right))
    for (const rawName of names) {
      const name = rawName.toString('utf8')
      if (!rawName.equals(Buffer.from(name)) || ++entries > limits.maxEntries) throw targetChanged()
      const absolute = join(path, name)
      const relative = prefix + name
      const stat = lstatSync(absolute, { bigint: true })
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        tree.update('D' + relative + '\0\n')
        visit(absolute, relative + '/')
      } else {
        bytes += stat.size
        if (!stat.isFile() || stat.nlink !== 1n || bytes > BigInt(limits.maxExpandedBytes)) throw targetChanged()
        const file = openSync(absolute, fileFlags)
        try {
          if (!sameFile(stat, fstatSync(file, { bigint: true }))) throw targetChanged()
          const hash = createHash('sha256')
          let read = 0n
          for (;;) {
            const size = readSync(file, buffer, 0, buffer.length, null)
            if (size === 0) break
            read += BigInt(size)
            if (read > stat.size) throw targetChanged()
            hash.update(buffer.subarray(0, size))
          }
          if (read !== stat.size || !sameFile(stat, fstatSync(file, { bigint: true }))
            || !sameFile(stat, lstatSync(absolute, { bigint: true }))) throw targetChanged()
          tree.update('F' + relative + '\0' + hash.digest('hex') + '\n')
        } finally { closeSync(file) }
      }
    }
    const current = lstatSync(path, { bigint: true })
    if (!sameDirectory(directory, current) || current.ctimeNs !== directory.ctimeNs || current.mtimeNs !== directory.mtimeNs) {
      throw targetChanged()
    }
  }
  try { visit(root, '') }
  catch (cause) {
    if (cause instanceof HarnessError) throw cause
    throw targetChanged(cause)
  }
  if (tree.digest('hex') !== digest) throw targetChanged()
}
