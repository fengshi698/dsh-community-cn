/** Preserve the platform's download-origin mark when copying managed files. */

import { constants } from 'node:fs'
import { lstat, open, writeFile } from 'node:fs/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'

const requireKoffi = createLazyRequire<typeof import('koffi')['default']>('koffi', import.meta.url)
const markMaxBytes = 16 * 1024
const quarantine = 'com.apple.quarantine'
const zoneIdentifier = ':Zone.Identifier'
const macNoAttribute = 93
const macCreateAttribute = 0x0002

type MacAttribute = (fd: number, name: string, bytes: Buffer, size: number, position: number, options: number) => number

function markFailure(message: string, cause?: unknown): HarnessError {
  return new HarnessError(message, 'MANAGED_TOOL_SOURCE_MARK_FAILED', { cause })
}

function checkMatchingMark(found: Buffer, expected: Buffer): void {
  if (!found.equals(expected)) throw markFailure('The managed file already has a different system source mark.')
}

async function copyMacMark(source: string, destination: string): Promise<void> {
  const koffi = requireKoffi()
  const libc = koffi.load(null)
  // Darwin defines ssize_t as signed long for both 64-bit hosts.
  const getAttribute = libc.func('long fgetxattr(int, const char *, _Out_ void *, size_t, uint32_t, int)') as MacAttribute
  const setAttribute = libc.func('int fsetxattr(int, const char *, const void *, size_t, uint32_t, int)') as MacAttribute
  const readMark = (fd: number): Buffer | undefined => {
    const bytes = Buffer.alloc(markMaxBytes)
    const length = getAttribute(fd, quarantine, bytes, bytes.length, 0, 0)
    if (length >= 0) return bytes.subarray(0, length)
    const errno = koffi.errno()
    if (errno === macNoAttribute) return undefined
    throw markFailure(`Could not read the macOS source mark (errno ${errno}).`)
  }
  const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK
  const sourceFile = await open(source, constants.O_RDONLY | flags)
  let mark: Buffer | undefined
  try {
    if (!(await sourceFile.stat()).isFile()) throw markFailure('The source mark requires a regular source file.')
    mark = readMark(sourceFile.fd)
  } finally {
    await sourceFile.close()
  }
  if (mark === undefined) return
  const targetFile = await open(destination, constants.O_RDWR | flags)
  try {
    if (!(await targetFile.stat()).isFile()) throw markFailure('The source mark requires a regular destination file.')
    const existing = readMark(targetFile.fd)
    if (existing !== undefined) {
      checkMatchingMark(existing, mark)
      return
    }
    if (setAttribute(targetFile.fd, quarantine, mark, mark.length, 0, macCreateAttribute) !== 0) {
      throw markFailure(`Could not write the macOS source mark (errno ${koffi.errno()}).`)
    }
  } finally {
    await targetFile.close()
  }
}

async function readWindowsMark(path: string): Promise<Buffer | undefined> {
  const stream = await open(path + zoneIdentifier, 'r').catch((cause: unknown) => {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined
    throw cause
  })
  if (stream === undefined) return undefined
  try {
    const bytes = Buffer.alloc(markMaxBytes + 1)
    let total = 0
    while (total < bytes.length) {
      const { bytesRead } = await stream.read(bytes, total, bytes.length - total, total)
      if (bytesRead === 0) return bytes.subarray(0, total)
      total += bytesRead
    }
    throw markFailure('The Windows source mark exceeds the byte limit.')
  } finally {
    await stream.close()
  }
}

async function copyWindowsMark(source: string, destination: string): Promise<void> {
  const original = await lstat(source, { bigint: true })
  if (!original.isFile()) throw markFailure('The source mark requires a regular source file.')
  const mark = await readWindowsMark(source)
  const current = await lstat(source, { bigint: true })
  if (!current.isFile() || original.dev !== current.dev || original.ino !== current.ino) {
    throw markFailure('The managed source file changed while reading its system source mark.')
  }
  if (mark === undefined) return
  if (!(await lstat(destination)).isFile()) throw markFailure('The source mark requires a regular destination file.')
  const existing = await readWindowsMark(destination)
  if (existing !== undefined) {
    checkMatchingMark(existing, mark)
    return
  }
  await writeFile(destination + zoneIdentifier, mark, { flag: 'wx' })
}

/**
 * Copy an existing quarantine xattr or Zone.Identifier stream without replacing a conflicting mark.
 * @param source - Absolute path to the authorized regular source file.
 * @param destination - Absolute path to the new, regular file in Host-owned staging.
 * @returns After copying the source mark, or immediately when the platform or source has none.
 * @throws When reading or copying a mark fails. The caller must discard the destination and skip execution.
 */
export async function preserveSourceMark(source: string, destination: string): Promise<void> {
  try {
    if (process.platform === 'darwin') await copyMacMark(source, destination)
    if (process.platform === 'win32') await copyWindowsMark(source, destination)
  } catch (cause) {
    if (cause instanceof HarnessError) throw cause
    throw markFailure('Could not preserve the system source mark on the managed file.', cause)
  }
}
