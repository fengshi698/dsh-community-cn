import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32, deflateRawSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { selectCatalog } from '../src/catalog.ts'
import { createStage, stage, stageConfig } from '../src/extract.ts'
import { bindSessionRun, runConfig } from '../src/run.ts'
import type { Run } from '../src/run.ts'
import type { Target } from '../src/types.ts'

interface ZipItem {
  name: string
  data?: Buffer
  attributes?: number
  expandedSize?: number
  crc?: number
}

// Small, inert ZIP records allow testing invalid metadata a ZIP writer would refuse.
function zip(items: ZipItem[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const item of items) {
    const name = Buffer.from(item.name)
    const data = item.data ?? Buffer.alloc(0)
    const compressed = deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(item.crc ?? crc32(data), 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(item.expandedSize ?? data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(0x031e, 4)
    local.copy(entry, 6, 4, 28)
    entry.writeUInt32LE(item.attributes ?? (0o100644 << 16) >>> 0, 38)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, name, compressed)
    central.push(entry, name)
    offset += local.length + name.length + compressed.length
  }
  const metadata = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(items.length, 8)
  end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(metadata.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, metadata, end])
}

function mach(cpu = 0x0100000c): Buffer {
  const data = Buffer.alloc(32)
  data.writeUInt32LE(0xfeedfacf)
  data.writeUInt32LE(cpu, 4)
  data.writeUInt32LE(2, 12)
  return data
}

function pe(cpu = 0x8664): Buffer {
  const data = Buffer.alloc(0x190)
  data.write('MZ')
  data.writeUInt32LE(0x80, 0x3c)
  data.write('PE\0\0', 0x80)
  data.writeUInt16LE(cpu, 0x84)
  data.writeUInt16LE(0xf0, 0x94)
  data.writeUInt16LE(0x0002, 0x96)
  data.writeUInt16LE(0x020b, 0x98)
  return data
}

const mac = selectCatalog('darwin-arm64', undefined, undefined).assets[0]!
const win = selectCatalog('win32-x64', undefined, undefined).assets[0]!
const signal = new AbortController().signal
let root: string
let archive: string
let dir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-extract-'))
  archive = join(root, 'verified content.archive')
  dir = join(root, 'stage 中文')
  await mkdir(dir, { mode: 0o700 })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function successfulRun(target: Target): Run {
  const version = target === 'win32-x64' ? '9.0.2' : '9.0'
  return async (_exe, args) => ({
    code: 0,
    out: args.includes('-version') ? `ffmpeg version ${version} Copyright (c) the FFmpeg developers\n` : '',
    err: '',
  })
}

it.each([
  ['../x', [{ name: '../x' }]],
  ['C:/x', [{ name: 'C:/x' }]],
  ['a:b', [{ name: 'a:b' }]],
  ['absolute', [{ name: '/x' }]],
  ['backslash', [{ name: 'a\\b' }]],
  ['case-collision', [{ name: 'Meta/record' }, { name: 'meta/LICENSE' }]],
  ['excessively deep path', [{ name: `${'d/'.repeat(33)}record` }]],
  ['duplicate', [{ name: 'Meta/record' }, { name: 'Meta/record' }]],
  ['device', [{ name: 'metadata/LpT1.txt' }]],
  ['file directory collision', [{ name: 'metadata' }, { name: 'metadata/record' }]],
  ['symlink', [{ name: 'metadata/link', attributes: (0o120777 << 16) >>> 0 }]],
  ['reparse point', [{ name: 'metadata/link', attributes: 0x0400 }]],
  ['too-large', [{ name: 'metadata/RECORD', expandedSize: 512 * 1024 ** 2 }]],
] satisfies [string, ZipItem[]][])('no activation for %s', async (_name, bad) => {
  await writeFile(archive, zip([{ name: mac.entry, data: mach() }, ...bad]))
  const run = vi.fn(successfulRun(mac.target))
  await expect(stage(mac, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_ARCHIVE_INVALID' })
  expect(run).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual([])
})

it.each([
  ['entry count', { maxEntries: 1, maxExpandedBytes: 128 }, { name: 'RECORD' }],
  ['expanded bytes', { maxEntries: 2, maxExpandedBytes: 32 }, { name: 'RECORD', data: Buffer.from('x') }],
] as const)('applies the Host %s limit', async (_name, limits, record) => {
  await writeFile(archive, zip([{ name: mac.entry, data: mach() }, record]))
  const run = vi.fn(successfulRun(mac.target))
  await expect(createStage(stageConfig(limits))(mac, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_ARCHIVE_INVALID' })
  expect(run).not.toHaveBeenCalled()
})

it.each([
  [mac, mach(0x01000007)],
  [win, pe(0xaa64)],
])('rejects the wrong CPU for $target', async (asset, data) => {
  await writeFile(archive, zip([{ name: asset.entry, data }]))
  const run = vi.fn(successfulRun(asset.target))
  await expect(stage(asset, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_ARCHIVE_INVALID' })
  expect(run).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual([])
})

it.each([{ expandedSize: 8 }, { crc: 0 }])('checks streamed bytes against the selected entry metadata %j', async (metadata) => {
  await writeFile(archive, zip([{ name: mac.entry, data: mach(), ...metadata }]))
  const run = vi.fn(successfulRun(mac.target))
  await expect(stage(mac, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_ARCHIVE_INVALID' })
  expect(run).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual([])
})

it.each([
  { name: 'wrong-version', versionStep: true, failure: { code: 0, out: 'ffmpeg version 9.0.20', err: '' } },
  { name: 'missing-dll', versionStep: false, failure: { code: 0xc0000135, out: '', err: '' } },
])('no activation for $name', async ({ versionStep, failure }) => {
  await writeFile(archive, zip([{ name: win.entry, data: pe() }]))
  const run: Run = async (...args) => {
    if (args[1].includes('-version') === versionStep) return failure
    return successfulRun(win.target)(...args)
  }
  await expect(stage(win, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_CHECK_FAILED' })
  expect(await readdir(dir)).toEqual([])
})

it.each([[mac, mach(), 'ffmpeg'], [win, pe(), 'ffmpeg.exe']] as const)('stages only the approved binary for $target', async (asset, data, name) => {
  await writeFile(archive, zip([
    { name: asset.entry, data },
    { name: 'unrelated.exe', data: Buffer.from('ignored bytes') },
  ]))
  const run = vi.fn(successfulRun(asset.target))
  const exe = join(dir, name)
  await expect(stage(asset, archive, dir, run, signal)).resolves.toEqual({ id: 'ffmpeg', exe, version: asset.version, origin: 'managed' })
  expect(await readdir(dir)).toEqual([name])
  expect(await readFile(exe)).toEqual(data)
  expect(run.mock.calls.map(call => call[0])).toEqual([exe, exe])
  expect(run.mock.calls[0]?.[1]).toContain('-version')
  expect(run.mock.calls[1]?.[1]).toContain('lavfi')
})

const runFixtureCommand = promisify(execFile)
const supportsSourceMarks = process.platform === 'darwin' || process.platform === 'win32'
const sourceMarkAsset = process.platform === 'win32' ? win : mac
const sourceMarkHeader = process.platform === 'win32' ? pe : mach
const sourceMark = process.platform === 'win32'
  ? '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://downloads.example.com/test.whl\r\n'
  : '0083;deadbeef;Synthetic Test;'

async function setTestSourceMark(path: string, value: string): Promise<void> {
  if (process.platform === 'win32') {
    await writeFile(`${path}:Zone.Identifier`, value)
    return
  }
  await runFixtureCommand('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, path])
}

async function testSourceMark(path: string): Promise<Buffer> {
  if (process.platform === 'win32') return readFile(`${path}:Zone.Identifier`)
  const { stdout } = await runFixtureCommand('/usr/bin/xattr', ['-p', '-x', 'com.apple.quarantine', path])
  return Buffer.from(stdout.replaceAll(/\s/gu, ''), 'hex')
}

it.runIf(supportsSourceMarks)('preserves a verified wheel’s source mark before the first executable check', async () => {
  await writeFile(archive, zip([{ name: sourceMarkAsset.entry, data: sourceMarkHeader() }]))
  await setTestSourceMark(archive, sourceMark)
  const expected = Buffer.from(sourceMark)
  const run: Run = async (...args) => {
    expect(await testSourceMark(args[0])).toEqual(expected)
    return successfulRun(sourceMarkAsset.target)(...args)
  }
  const prepared = await stage(sourceMarkAsset, archive, dir, run, signal)
  expect(await testSourceMark(prepared.exe)).toEqual(expected)
  expect(await testSourceMark(archive)).toEqual(expected)
})

it.runIf(supportsSourceMarks)('leaves no executable when a source mark cannot be read within the limit', async () => {
  await writeFile(archive, zip([{ name: sourceMarkAsset.entry, data: sourceMarkHeader() }]))
  await setTestSourceMark(archive, sourceMark + 'a'.repeat(16 * 1024))
  const run = vi.fn(successfulRun(sourceMarkAsset.target))
  await expect(stage(sourceMarkAsset, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_SOURCE_MARK_FAILED' })
  expect(run).not.toHaveBeenCalled()
  expect(await readdir(dir)).toEqual([])
})

it('preserves an existing file when the staging directory is occupied', async () => {
  await writeFile(archive, zip([{ name: mac.entry, data: mach() }]))
  const original = join(dir, 'ffmpeg')
  await writeFile(original, 'existing content')
  const run = vi.fn(successfulRun(mac.target))
  await expect(stage(mac, archive, dir, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_STAGE_FAILED' })
  expect(run).not.toHaveBeenCalled()
  expect(await readFile(original, 'utf8')).toBe('existing content')
})

it('refuses a staging directory linked to another directory', async () => {
  await writeFile(archive, zip([{ name: mac.entry, data: mach() }]))
  const link = join(root, 'link')
  await symlink(dir, link, 'junction')
  try {
    const run = vi.fn(successfulRun(mac.target))
    await expect(stage(mac, archive, link, run, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_STAGE_FAILED' })
    expect(run).not.toHaveBeenCalled()
    expect(await readdir(dir)).toEqual([])
  } finally {
    await unlink(link)
  }
})

function runnerFixture(config = runConfig({})) {
  const ctx = new Context()
  const token = Symbol('parent') as ToolRunContext['token']
  const call = 'call' as ToolRunContext['callId']
  const exec: ToolRunContext = {
    callId: call, rootCallId: call, name: 'video', arguments: {}, token: Symbol('child') as ToolRunContext['token'],
    parent: { token, host: undefined }, signal, deferContext() {}, concludeTurn() {},
  }
  const cwd = dir
  const resolve = vi.fn(() => ({ mode: 'read-only' as const, workspaceRoot: join(cwd, 'workspace') }))
  const confine = vi.fn(async (argv: readonly string[]) => ({
    argv: ['/runner', ...argv], enforcement: 'full' as const, denialSignatures: ['operation not permitted'], runnerFailureRules: [],
  }))
  const spawn = vi.fn((_spec: SubprocessSpawnSpec): SubprocessHandle => ({
    stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
    collected: { stdout: { readFrom: () => ({ text: 'out', nextOffset: 3, lossy: false }) } },
    done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, waitForExit: async () => true,
  }))
  ctx.provide('sandboxPolicy', { resolve })
  ctx.provide('sandbox', { confine })
  ctx.provide('subprocess', { spawn })
  const exe = join(dir, 'ffmpeg')
  const sessionRun = bindSessionRun(ctx, config, path => path === exe)
  return { run: sessionRun(exec), resolve, confine, spawn, exe, cwd, token }
}

it('denial survives', async () => {
  const { run, confine, spawn, exe, cwd } = runnerFixture()
  const denial = new Error('read-only policy denied preparation')
  confine.mockRejectedValue(denial)
  await expect(run(exe, ['-version'], cwd, {}, signal)).rejects.toBe(denial)
  expect({ plainSpawns: spawn.mock.calls.length, writes: (await readdir(dir)).length }).toEqual({ plainSpawns: 0, writes: 0 })
})

it('delegates argv and cancellation with the inherited parent policy', async () => {
  const { run, resolve, confine, spawn, exe, cwd, token } = runnerFixture()
  const args = ['-i', '文件 空格;literal.mp4']
  const abort = new AbortController()
  await expect(run(exe, args, cwd, {}, abort.signal)).resolves.toEqual({ code: 0, out: 'out', err: '' })
  expect(resolve).toHaveBeenCalledWith({ parent: token })
  expect(confine).toHaveBeenCalledWith([exe, ...args], { mode: 'read-only', workspaceRoot: join(cwd, 'workspace') }, expect.any(AbortSignal))
  const { argv, cwd: receivedDirectory, signal: receivedSignal } = spawn.mock.calls[0]![0]
  expect(argv).toEqual(['/runner', exe, ...args])
  expect(receivedDirectory).toBe(cwd)
  abort.abort()
  expect(receivedSignal?.aborted).toBe(true)
})

it('refuses an absolute executable outside the Host allowance before confinement', async () => {
  const { run, confine, spawn, cwd } = runnerFixture()
  await expect(run(join(cwd, 'arbitrary.exe'), [], cwd, {}, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_RUN_UNAPPROVED' })
  expect(confine).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

it('aborts and awaits the managed subprocess when the Host time limit expires', async () => {
  const { run, spawn, exe, cwd } = runnerFixture(runConfig({ timeoutMs: 20 }))
  let settled = false
  spawn.mockImplementationOnce(spec => ({
    stdin: undefined, stdout: undefined, stderr: undefined, control: undefined, collected: {},
    done: new Promise((resolve) => {
      spec.signal?.addEventListener('abort', () => {
        settled = true
        resolve({ exitCode: null, signal: 'SIGTERM' })
      }, { once: true })
    }),
    terminate() {}, waitForExit: async () => settled,
  }))
  await expect(run(exe, ['-version'], cwd, {}, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_RUN_TIMEOUT' })
  expect(settled).toBe(true)
})

it('reports a wrapped process denial without attempting an unconfined launch', async () => {
  const { run, spawn, exe, cwd } = runnerFixture()
  spawn.mockReturnValueOnce({
    stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
    collected: { stderr: { readFrom: () => ({ text: 'Operation not permitted', nextOffset: 23, lossy: false }) } },
    done: Promise.resolve({ exitCode: 1, signal: null }), terminate() {}, waitForExit: async () => true,
  })
  await expect(run(exe, ['-version'], cwd, {}, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_RUN_DENIED' })
  expect(spawn.mock.calls.map(([spec]) => spec.argv)).toEqual([['/runner', exe, '-version']])
})
