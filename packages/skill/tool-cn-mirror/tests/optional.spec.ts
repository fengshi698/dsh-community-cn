/** Offline tests for on-demand tarballs and portable Git dependency checks. */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { Header } from 'tar'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createStage, stageConfig } from '../src/extract.ts'
import { gitArchives, gitFiles, probeArchives, probeExecutables } from '../src/optional-assets.ts'
import { createToolStore } from '../src/prepare.ts'
import { invocation } from '../src/resolve.ts'
import { installShellResolver } from '../src/shell.ts'
import type { Run } from '../src/run.ts'

it('falls back to the original command offline only while the same workspace is authorized', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  let workspaceRoot = '/project'
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot }) })
  const exec = { name: 'bash', agent: { session: {} }, signal: new AbortController().signal } as ToolExecution
  const offline = new HarnessError('Offline', 'MANAGED_DOWNLOAD_UNAVAILABLE')
  const prepare = vi.fn(async (): Promise<never> => { throw offline })
  installShellResolver(ctx, prepare)
  const command = 'git status'
  await expect(ctx.localShellCommand!(command, exec)).resolves.toBe(command)
  prepare.mockImplementationOnce(async () => { workspaceRoot = '/other'; throw offline })
  await expect(ctx.localShellCommand!(command, exec)).rejects.toMatchObject({ code: 'MANAGED_TOOL_NOT_APPROVED' })
  prepare.mockRejectedValueOnce(new HarnessError('Corrupt cache', 'MANAGED_DOWNLOAD_CACHE_CHANGED'))
  await expect(ctx.localShellCommand!(command, exec)).rejects.toMatchObject({ code: 'MANAGED_DOWNLOAD_CACHE_CHANGED' })
})

const target = 'darwin-arm64'
const signal = new AbortController().signal

function pin(data: Buffer) {
  return { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
}

function program(marker: number) {
  const data = Buffer.alloc(64, marker)
  data.writeUInt32LE(0xfeedfacf)
  data.writeUInt32LE(0x0100000c, 4)
  data.writeUInt32LE(2, 12)
  return data
}

function entry(path: string, data: Buffer) {
  const header = new Header({ path, type: 'File', size: data.length, mode: 0o755 })
  header.encode()
  return Buffer.concat([header.block!, data, Buffer.alloc(512 - data.length)])
}

async function fixture(id: 'ffprobe' | 'git', maxEntries?: number) {
  const home = await mkdtemp(join(tmpdir(), 'dsh 工具 '))
  const archive = join(home, 'archive')
  const exe = program(1)
  const helper = program(2)
  const asset = id === 'git' ? gitArchives[target] : probeArchives[target]
  const files = id === 'git'
    ? [entry('./bin/git', exe), entry('./libexec/git-core/git-remote-http', helper), entry('./bin/unrelated', helper)]
    : [entry('package/package.json', Buffer.from('{"scripts":{"install":"unused"}}')), entry(asset.entry, exe)]
  const bytes = gzipSync(Buffer.concat([...files, Buffer.alloc(1024)]))
  // Keep the catalog and the extractor's independent layout checks on the same fixture bytes.
  function useFixture(record: ReturnType<typeof pin>, data: Buffer) {
    const { bytes, sha256 } = record
    onTestFinished(() => { Object.assign(record, { bytes, sha256 }) })
    Object.assign(record, pin(data))
  }
  useFixture(asset, bytes)
  if (id === 'git') {
    useFixture(gitFiles[target]['bin/git']!, exe)
    useFixture(gitFiles[target]['bin/git-remote-https']!, helper)
  } else {
    useFixture(probeExecutables[target], exe)
  }
  await writeFile(archive, bytes)
  const fetchVerified = vi.fn(async () => archive)
  const store = createToolStore({
    home, target, systemPath: '', transport: { fetchVerified },
    stage: createStage(stageConfig(maxEntries === undefined ? {} : { maxEntries })),
  })
  onTestFinished(async () => {
    await store.close()
    await rm(home, { force: true, recursive: true })
  })
  const run = vi.fn<Run>(async (path, args, _cwd, _env, active) => {
    expect(store.isApprovedExecutable(path)).toBe(true)
    if (!path.startsWith(home)) return { code: 1, out: '', err: '' }
    if (id === 'git') {
      expect(await store.launchEnvironment(path, active)).toEqual({ GIT_EXEC_PATH: dirname(path).replaceAll('\\', '/') })
      return { code: 0, out: 'git version 2.56.1', err: '' }
    }
    if (args[0] === '-version') return { code: 0, out: 'ffprobe version 9.0.2-test', err: '' }
    expect((await readFile(args.at(-1)!)).subarray(0, 4).toString()).toBe('RIFF')
    return { code: 0, out: '{"streams":[{"codec_type":"audio","sample_rate":"8000"}],"format":{"duration":"1.000"}}', err: '' }
  })
  const prepare = () => store.prepare({ id, notify: vi.fn(), signal }, run)
  return { home, store, archive, prepare, run, fetchVerified }
}

it.each(['ffprobe', 'git'] as const)('downloads %s only on demand, verifies the installation on reuse', async (id) => {
  const { store, prepare, fetchVerified, run } = await fixture(id)
  expect(await store.current(id)).toBeUndefined()
  expect(fetchVerified).not.toHaveBeenCalled()
  const ready = await prepare()
  expect(ready).toMatchObject({ id, origin: 'managed' })
  expect(await store.current(id)).toEqual(ready)
  expect(await prepare()).toEqual(ready)
  expect(fetchVerified).toHaveBeenCalledOnce()
  expect(fetchVerified).toHaveBeenCalledWith(expect.objectContaining({ orderedSources: true, scope: { target, tool: id, resource: 'archive' } }),
    expect.any(AbortSignal), expect.any(Function))
  expect(run.mock.calls.filter(([exe]) => exe === ready.exe)).toHaveLength(id === 'git' ? 1 : 2)
  expect((await readdir(dirname(ready.exe))).sort()).toEqual(id === 'git' ? ['git', 'git-remote-https'] : ['ffprobe'])
})

it.each(['git-remote-https', 'unlisted.dylib'])('rejects %s changes immediately before a Git launch and repairs on demand', async (file) => {
  const { store, prepare, fetchVerified } = await fixture('git')
  const ready = await prepare()
  await writeFile(join(dirname(ready.exe), file), 'untrusted')
  await expect(store.launchEnvironment(ready.exe, signal)).rejects.toMatchObject({ code: 'MANAGED_TOOL_RUN_UNAPPROVED' })
  expect(await store.current('git')).toBeUndefined()
  expect(await prepare()).toEqual(ready)
  expect(fetchVerified).toHaveBeenCalledTimes(2)
})

it.each(['ffprobe', 'git'] as const)('checks %s archive limits and rejects a corrupt download before launch', async (id) => {
  const { home, archive, prepare, run, store } = await fixture(id, 1)
  await expect(prepare()).rejects.toMatchObject({ code: 'MANAGED_TOOL_ARCHIVE_INVALID' })
  await writeFile(archive, 'not the pinned release')
  await expect(prepare()).rejects.toMatchObject({ code: 'MANAGED_TOOL_ARCHIVE_INVALID' })
  expect(run.mock.calls.some(([exe]) => exe.startsWith(home))).toBe(false)
  expect(await store.current(id)).toBeUndefined()
})

it('adds a private helper path to Git command hints and retains the MinGit certificate bundle', () => {
  const git = { id: 'git', origin: 'managed', version: '2.56.1', exe: '/tmp/git tools/bin/git' } as const
  expect(invocation(git, 'bash')).toBe("'/tmp/git tools/bin/git' '--exec-path=/tmp/git tools/bin'")
  expect(invocation({ ...git, origin: 'system' }, 'bash')).toBe("'/tmp/git tools/bin/git'")
  expect(invocation({ ...git, exe: String.raw`C:\tools\ucrt64\bin\git.exe` }, 'pwsh'))
    .toContain("'--exec-path=C:/tools/ucrt64/bin' -c 'http.sslCAInfo=C:/tools/ucrt64/etc/ssl/certs/ca-bundle.crt'")
})
