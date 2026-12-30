/** Windows native publication pins the verified directories and moves by handle. */

import { lstatSync, mkdtempSync, mkdirSync, rmSync, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { publishDirectory } from '../src/publish-directory.ts'

const { physical, open, info, move, close, lastError } = vi.hoisted(() => ({
  physical: new Map<string, string>(),
  open: vi.fn<(_path: string, _access: number, _share: number, _sec: null, _mode: number, _flags: number, _template: null) => bigint>(),
  info: vi.fn<(_handle: bigint, _data: Buffer) => number>(),
  move: vi.fn<(_handle: bigint, _io: Buffer, _data: Buffer, _size: number, _kind: number) => number>(),
  close: vi.fn<(_handle: bigint) => number>(),
  lastError: vi.fn<() => number>(),
}))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    lstatSync: (path: string, options: { bigint: true }) => fs.lstatSync(physical.get(path) ?? path, options),
    realpathSync: Object.assign((path: string) => fs.realpathSync(path), {
      native: (path: string) => path,
    }),
  }
})

vi.mock('@deepseek-ai/dsh-lazy-require', () => ({
  createLazyRequire: () => () => ({
    load: () => ({
      func: (_convention: string, name: string) => ({
        CreateFileW: open,
        GetFileInformationByHandle: info,
        NtSetInformationFile: move,
        CloseHandle: close,
        RtlNtStatusToDosError: lastError,
      })[name],
    }),
  }),
}))

const drive = 'C:\\'
const workspace = drive + 'workspace'
const parent = workspace + '\\nested'
const destination = parent + '\\新的 项目'

function fixture(fault?: 'reparse' | 'changed-source' | 'locked-parent' | 'reparse-private', separate = false) {
  const privateParent = drive + 'host-temp'
  const stage = (separate ? privateParent : parent) + '\\.dsh-clone-example'
  const source = stage + '\\checkout'
  const paths = separate ? [drive, workspace, privateParent, parent, stage, source] : [drive, workspace, parent, stage, source]
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32' })
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', { value: platform })
    physical.clear()
    vi.resetAllMocks()
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh native publish '))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const stats = new Map<string, BigIntStats>()
  for (const [index, path] of paths.entries()) {
    const file = join(root, String(index))
    mkdirSync(file)
    physical.set(path, file)
    stats.set(path, lstatSync(file, { bigint: true }))
  }

  open.mockImplementation((path) => {
    const opened = path.replace(/^\\\\\?\\/u, '')
    if (fault === 'locked-parent' && opened === parent) return -1n
    return BigInt(paths.indexOf(opened) + 1)
  })
  info.mockImplementation((handle, data) => {
    const path = paths[Number(handle) - 1]!
    const stat = stats.get(path)!
    const changed = fault === 'changed-source' && path === source
    const ino = changed ? stat.ino + 1n : stat.ino
    const reparse = (fault === 'reparse' && path === workspace) || (fault === 'reparse-private' && path === privateParent)
    data.writeUInt32LE(reparse ? 0x410 : 0x10, 0)
    data.writeUInt32LE(Number(stat.dev & 0xffff_ffffn), 28)
    data.writeUInt32LE(Number(ino >> 32n), 44)
    data.writeUInt32LE(Number(ino & 0xffff_ffffn), 48)
    return 1
  })
  move.mockReturnValue(0)
  close.mockReturnValue(1)

  return () => publishDirectory(
    { path: stage, stat: stats.get(stage)! },
    { path: source, stat: stats.get(source)! },
    { path: parent, stat: stats.get(parent)! },
    destination,
  )
}

it('holds the ancestor and staging handles during a non-replacing move into the verified directory', () => {
  const publish = fixture()
  expect(publish()).toBe(true)
  expect(open.mock.calls.map(([path]) => path.replace(/^\\\\\?\\/u, ''))).toEqual([drive, workspace, parent, parent + '\\.dsh-clone-example', parent + '\\.dsh-clone-example\\checkout'])
  expect(open.mock.calls.every(([, , sharing, , , flags]) => (sharing & 4) === 0 && (flags & 0x00200000) !== 0)).toBe(true)
  expect(open.mock.calls.at(-1)?.[1]).toBe(0x00110080)
  expect(move).toHaveBeenCalledOnce()
  const [handle, io, data, size, kind] = move.mock.calls[0]!
  expect({ handle, kind, size, io: io.length }).toEqual({ handle: 5n, kind: 10, size: data.length, io: 16 })
  expect(data.readUInt32LE(0)).toBe(0)
  expect(data.readBigInt64LE(8)).toBe(3n)
  expect(data.subarray(20, 20 + data.readUInt32LE(16)).toString('utf16le')).toBe('新的 项目')
  expect(close.mock.calls.flat()).toEqual([5n, 4n, 3n, 2n, 1n])
  expect(move.mock.invocationCallOrder[0]).toBeLessThan(close.mock.invocationCallOrder[0]!)
})

it.each([
  ['reparse', [2n, 1n]],
  ['changed-source', [5n, 4n, 3n, 2n, 1n]],
  ['locked-parent', [2n, 1n]],
] as const)('refuses publication for a %s directory', (fault, closed) => {
  const publish = fixture(fault)
  expect(publish).toThrow(expect.objectContaining({ code: 'MANAGED_DIRECTORY_CHANGED' }))
  expect(move).not.toHaveBeenCalled()
  expect(close.mock.calls.flat()).toEqual(closed)
})

it('preserves a destination that another writer already occupied', () => {
  const publish = fixture()
  move.mockReturnValue(0xc0000035 | 0)
  lastError.mockReturnValue(183)
  expect(publish()).toBe(false)
  expect(close.mock.calls.flat()).toEqual([5n, 4n, 3n, 2n, 1n])
})

it('pins the separate private staging chain before a same-volume move', () => {
  const publish = fixture(undefined, true)
  expect(publish()).toBe(true)
  expect(open.mock.calls.map(([path]) => path.replace(/^\\\\\?\\/u, '')).slice(0, 4)).toEqual([drive, workspace, drive + 'host-temp', parent])
  expect(move).toHaveBeenCalledOnce()
  const [sourceHandle, , request] = move.mock.calls[0]!
  expect(sourceHandle).toBe(6n)
  expect(request.readBigInt64LE(8)).toBe(4n)
})

it('refuses a reparse point in the separate private staging chain', () => {
  const publish = fixture('reparse-private', true)
  expect(publish).toThrow(expect.objectContaining({ code: 'MANAGED_DIRECTORY_CHANGED' }))
  expect(move).not.toHaveBeenCalled()
  expect(close.mock.calls.flat()).toEqual([3n, 2n, 1n])
})
