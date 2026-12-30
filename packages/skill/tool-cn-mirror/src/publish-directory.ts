/** Publish a completed directory on the same filesystem, refusing an occupied destination. */

import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from 'node:fs'
import { basename, dirname, win32 } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'

const requireKoffi = createLazyRequire<typeof import('koffi')['default']>('koffi', import.meta.url)

interface Directory {
  readonly path: string
  readonly stat: BigIntStats
}

/**
 * Check that a directory still has the recorded identity at its canonical path.
 * @param stat - Directory identity captured before the operation.
 * @param current - Latest non-following stat, if the path is still present.
 * @returns Whether both stats identify the same directory.
 */
export function sameDirectory(stat: BigIntStats, current: BigIntStats | undefined): boolean {
  return current?.isDirectory() === true && current.dev === stat.dev && current.ino === stat.ino
}

function changed(): HarnessError {
  return new HarnessError('A directory changed while saving the result. Check the workspace and retry.', 'MANAGED_DIRECTORY_CHANGED')
}

function failed(error: number): HarnessError {
  return new HarnessError('Could not move the verified directory to the destination (system error ' + String(error) + ').', 'MANAGED_DIRECTORY_PUBLISH_FAILED')
}

function checked(directory: Directory): void {
  if (!sameDirectory(directory.stat, lstatSync(directory.path, { bigint: true }))
    || realpathSync.native(directory.path) !== directory.path) throw changed()
}

function closed(fd: number): void {
  try {
    closeSync(fd)
  } catch (_closeError) {
    // Closing this read-only descriptor cannot change the completed namespace operation.
  }
}

function publishMac(stage: Directory, source: Directory, parent: Directory, destination: string): boolean {
  const koffi = requireKoffi()
  const libc = koffi.load(null)
  const rename = libc.func('int renameatx_np(int, const char *, int, const char *, unsigned int)')
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY
  const from = openSync(stage.path, flags)
  try {
    const to = openSync(parent.path, flags)
    try {
      if (!sameDirectory(stage.stat, fstatSync(from, { bigint: true }))
        || !sameDirectory(parent.stat, fstatSync(to, { bigint: true }))) throw changed()
      checked(source)
      const renameExclusive = 0x00000004
      if (rename(from, basename(source.path), to, basename(destination), renameExclusive) !== 0) {
        const error = koffi.errno()
        if (error === 17) return false
        throw failed(error)
      }
      return true
    } finally { closed(to) }
  } finally { closed(from) }
}

function publishWindows(stage: Directory, source: Directory, parent: Directory, destination: string): boolean {
  if (!/^[a-z]:\\$/iu.test(win32.parse(parent.path).root)) throw changed()
  const koffi = requireKoffi()
  const kernel32 = koffi.load('kernel32.dll')
  const ntdll = koffi.load('ntdll.dll')
  const open = kernel32.func('__stdcall', 'CreateFileW', 'intptr', ['str16', 'uint', 'uint', 'void *', 'uint', 'uint', 'void *']) as (
    path: string, access: number, share: number, attributes: null, disposition: number, flags: number, template: null,
  ) => number | bigint
  const info = kernel32.func('__stdcall', 'GetFileInformationByHandle', 'int', ['intptr', 'void *']) as (
    handle: bigint, data: Buffer,
  ) => number
  const move = ntdll.func('__stdcall', 'NtSetInformationFile', 'int', ['intptr', 'void *', 'void *', 'uint', 'int']) as (
    handle: bigint, ioStatus: Buffer, data: Buffer, length: number, kind: number,
  ) => number
  const close = kernel32.func('__stdcall', 'CloseHandle', 'int', ['intptr'])
  const dosError = ntdll.func('__stdcall', 'RtlNtStatusToDosError', 'uint', ['int']) as (status: number) => number
  const handles: bigint[] = []
  const readAttributes = 0x00000080
  const fileTraverse = 0x00000020
  const deleteAccess = 0x00010000
  const synchronize = 0x00100000
  const openExisting = 3
  const shareReadWrite = 3
  const directoryAndReparsePoint = 0x02200000
  const directoryAttribute = 0x10
  const reparseAttribute = 0x400

  function pinDirectory(path: string, access: number, expected?: BigIntStats): bigint {
    // Omitting FILE_SHARE_DELETE prevents moving or replacing the opened directory while it is held.
    const handle = BigInt(open(win32.toNamespacedPath(path), access, shareReadWrite, null, openExisting, directoryAndReparsePoint, null))
    if (handle === -1n || handle === 0n) throw changed()
    handles.push(handle)
    const data = Buffer.alloc(52)
    if (info(handle, data) === 0) throw changed()
    const attributes = data.readUInt32LE(0)
    const volume = BigInt(data.readUInt32LE(28))
    const fileIndex = (BigInt(data.readUInt32LE(44)) << 32n) | BigInt(data.readUInt32LE(48))
    if (!(attributes & directoryAttribute) || (attributes & reparseAttribute)
      || (expected && (fileIndex === 0n || expected.ino !== fileIndex || expected.dev !== volume))) throw changed()
    return handle
  }

  function ancestorsOf(path: string): string[] {
    const ancestors: string[] = []
    for (let current = path; current !== win32.dirname(current);) {
      current = win32.dirname(current)
      ancestors.unshift(current)
    }
    return ancestors
  }
  try {
    for (const path of new Set([...ancestorsOf(parent.path), ...ancestorsOf(stage.path)])) {
      if (path !== parent.path) pinDirectory(path, readAttributes | fileTraverse)
    }
    const to = pinDirectory(parent.path, readAttributes | fileTraverse, parent.stat)
    pinDirectory(stage.path, readAttributes | fileTraverse, stage.stat)
    const from = pinDirectory(source.path, readAttributes | deleteAccess | synchronize, source.stat)
    checked(parent)
    checked(stage)
    checked(source)

    // The NT call accepts a directory handle in RootDirectory on Windows versions where the Win32 wrapper rejects it.
    // FILE_RENAME_INFORMATION uses an aligned pointer on Windows x64. ReplaceIfExists stays zero.
    const name = Buffer.from(win32.basename(destination), 'utf16le')
    const request = Buffer.alloc(24 + name.length)
    request.writeBigInt64LE(to, 8)
    request.writeUInt32LE(name.length, 16)
    name.copy(request, 20)
    const fileRenameInformation = 10
    const status = move(from, Buffer.alloc(16), request, request.length, fileRenameInformation)
    if (status !== 0) {
      const error = dosError(status)
      if (error === 80 || error === 183) return false
      throw failed(error)
    }
    return true
  } finally {
    for (const handle of handles.reverse()) close(handle)
  }
}

/**
 * Atomically move a verified staging directory into an unused destination on macOS or Windows.
 * @param stage - Private staging parent on the same filesystem as the verified destination.
 * @param source - Completed direct child of that staging directory.
 * @param parent - Verified destination parent.
 * @param destination - Full path for the new directory in that parent.
 * @returns True on publication, or false if another directory or file already occupies the destination.
 * @throws On a changed staging path or failed system move.
 */
export function publishDirectory(stage: Directory, source: Directory, parent: Directory, destination: string): boolean {
  const parentOf = (path: string) => process.platform === 'win32' ? win32.dirname(path) : dirname(path)
  if (parentOf(source.path) !== stage.path || parentOf(destination) !== parent.path
    || stage.stat.dev !== parent.stat.dev || source.stat.dev !== stage.stat.dev) throw changed()
  if (process.platform === 'darwin') return publishMac(stage, source, parent, destination)
  if (process.platform === 'win32') return publishWindows(stage, source, parent, destination)
  throw new HarnessError('Directory delivery requires a supported community Desktop platform.', 'MANAGED_DIRECTORY_PUBLISH_UNAVAILABLE')
}
