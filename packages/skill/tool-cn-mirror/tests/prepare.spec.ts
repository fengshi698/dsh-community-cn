import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Stage } from '../src/extract.ts'
import { createToolStore } from '../src/prepare.ts'
import type { ToolStore } from '../src/prepare.ts'
import type { Run } from '../src/run.ts'
import type { Transport } from '../src/transport.ts'
import type { Asset } from '../src/types.ts'

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')

function fixture(version: string, label: string) {
  const contents = `${version}\n${label}`
  const asset: Asset = {
    id: 'ffmpeg', check: 'ffmpeg', target: 'darwin-arm64', version, requires: [], license: 'test',
    entry: 'ffmpeg', sha256: digest(contents), bytes: Buffer.byteLength(contents),
    sources: [{ url: 'https://example.test/ffmpeg.whl', redirects: [] }],
  }
  return { asset, contents }
}

const original = fixture('1.0', 'last-good')
const update = fixture('2.0', 'new-release')

function request(signal = new AbortController().signal) {
  return { id: 'ffmpeg' as const, signal, notify: vi.fn() }
}

async function readLabel(path: string) {
  return (await readFile(path, 'utf8')).split('\n')[1]
}

describe('managed installation transactions', () => {
  let home: string
  let first: string
  let second: string
  let stores: ToolStore[]

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh test 工具 '))
    stores = []
    first = join(home, 'first.whl')
    second = join(home, 'second.whl')
    await writeFile(first, original.contents)
    await writeFile(second, update.contents)
  })

  afterEach(async () => {
    await Promise.all(stores.map(store => store.close()))
    await rm(home, { recursive: true, force: true })
  })

  function store(active = original, options: { transport?: Transport; stage?: Stage } = {}) {
    const installed = createToolStore({
      home, target: active.asset.target,
      catalog: { revision: 1, assets: [active.asset] },
      retainedAssets: [original.asset, update.asset],
      executablePins: new Map([original, update, active].map(({ asset }) => [asset.sha256, {
        bytes: asset.bytes, sha256: asset.sha256,
      }])),
      systemPath: '',
      transport: options.transport ?? { fetchVerified: vi.fn<Transport['fetchVerified']>(async item => item.sha256 === original.asset.sha256 ? first : second) },
      stage: options.stage ?? (async (asset, archive, dir, run, signal) => {
        const exe = join(dir, 'ffmpeg')
        await writeFile(exe, await readFile(archive), { mode: 0o700 })
        await run(exe, ['-version'], dir, {}, signal)
        return { exe, id: asset.id, version: asset.version, origin: 'managed' }
      }),
    })
    stores.push(installed)
    return installed
  }

  function runner(installed: ToolStore) {
    return vi.fn<Run>(async (exe, argv, _cwd, _env, signal) => {
      signal.throwIfAborted()
      expect(installed.isApprovedExecutable(exe)).toBe(true)
      expect(installed.isApprovedExecutable(first)).toBe(false)
      const [version] = (await readFile(exe, 'utf8')).split('\n')
      return { code: 0, out: argv[0] === '-version' ? `ffmpeg version ${version}\n` : '', err: '' }
    })
  }

  it('rejects unknown tools and platforms before opening a storage path', async () => {
    const installed = store()
    const id = '..' as Asset['id']
    const run = runner(installed)
    await expect(installed.current(id)).rejects.toMatchObject({ code: 'MANAGED_TOOL_STORE_CONFIG' })
    await expect(installed.prepare({ ...request(), id }, run)).rejects.toMatchObject({ code: 'MANAGED_TOOL_STORE_CONFIG' })
    expect(() => createToolStore({ home, target: '..' as Asset['target'], transport: { fetchVerified: vi.fn() } }))
      .toThrow(expect.objectContaining({ code: 'MANAGED_TOOL_STORE_CONFIG' }))
    expect(await readdir(home)).not.toContain('tools')
  })

  it('shares transfer only', async () => {
    const started = Promise.withResolvers<AbortSignal>()
    const transfer = Promise.withResolvers<string>()
    const fetchVerified = vi.fn<Transport['fetchVerified']>(async (_item, signal, notify) => {
      started.resolve(signal)
      notify({ phase: 'fetch', bytes: 1, total: original.asset.bytes, host: 'example.test' })
      return transfer.promise.finally(() => { signal.throwIfAborted() })
    })
    const installed = store(original, { transport: { fetchVerified } })
    const cancel = new AbortController()
    const left = request(cancel.signal)
    const joined = Promise.withResolvers<undefined>()
    const right = request()
    right.notify.mockImplementation(() => { joined.resolve(undefined) })
    const leftRun = runner(installed)
    const rightRun = runner(installed)
    const one = expect(installed.prepare(left, leftRun)).rejects.toMatchObject({ name: 'AbortError' })
    const two = installed.prepare(right, rightRun)
    try {
      const [transferSignal] = await Promise.all([started.promise, joined.promise])
      cancel.abort()
      await one
      expect(transferSignal.aborted).toBe(false)
    } finally {
      transfer.resolve(first)
    }
    expect((await two).version).toBe('1.0')
    expect(fetchVerified).toHaveBeenCalledTimes(1)
    expect(leftRun).not.toHaveBeenCalled()
    expect(rightRun).toHaveBeenCalled()
  })

  it('cancels a queued Session while the preceding Session is checking its executable', async () => {
    const installed = store()
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const run = runner(installed)
    const held = installed.prepare(request(), async (...args) => {
      started.resolve(undefined)
      await release.promise
      return run(...args)
    })
    await started.promise
    const abort = new AbortController()
    const queuedRun = runner(installed)
    let failure: unknown
    const queued = installed.prepare(request(abort.signal), queuedRun).catch((cause: unknown) => {
      failure = cause
    })
    try {
      abort.abort()
      await vi.waitFor(() => {
        expect(failure).toMatchObject({ name: 'AbortError' })
      }, { timeout: 300 })
      expect(queuedRun).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([held, queued])
    }
    await expect(held).resolves.toMatchObject({ version: '1.0' })
    await expect(installed.current('ffmpeg')).resolves.toMatchObject({ version: '1.0' })
    expect(queuedRun).not.toHaveBeenCalled()
  })

  it('checks warmed executable under each caller and does not publish a denied result', async () => {
    const installed = store()
    const allowed = runner(installed)
    await installed.prepare(request(), allowed)
    const denied = vi.fn<Run>(async () => { throw new Error('policy denied') })
    await expect(installed.prepare(request(), denied)).rejects.toThrow('policy denied')
    expect(denied).toHaveBeenCalledTimes(1)
    expect((await installed.current('ffmpeg'))?.version).toBe('1.0')
    expect(allowed).toHaveBeenCalledTimes(1)
  })

  it.each(['crash', 'disk-full', 'last-cancel', 'damaged-active'] as const)('recovers %s', async (fault) => {
    const old = store()
    const previous = await old.prepare(request(), runner(old))
    await old.close()

    if (fault === 'crash') {
      const orphan = join(home, 'tools', original.asset.target, 'ffmpeg', `.stage-${randomUUID()}`)
      await mkdir(orphan)
      await writeFile(join(orphan, 'unfinished'), 'partial bytes')
      const reopened = store(update)
      await expect(reopened.current('ffmpeg')).resolves.toEqual(previous)
      await expect(readdir(orphan)).rejects.toMatchObject({ code: 'ENOENT' })
    }

    if (fault === 'disk-full') {
      const full: Stage = async (_asset, _archive, dir) => {
        await writeFile(join(dir, 'ffmpeg'), 'partial bytes')
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      }
      const reopened = store(update, { stage: full })
      await expect(reopened.prepare(request(), runner(reopened))).rejects.toMatchObject({ cause: { code: 'ENOSPC' } })
      await reopened.close()
    }


    if (fault === 'last-cancel') {
      const started = Promise.withResolvers<AbortSignal>()
      const stopped = Promise.withResolvers<undefined>()
      const fetchVerified: Transport['fetchVerified'] = async (_item, signal) => {
        started.resolve(signal)
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            stopped.resolve(undefined)
            reject(new DOMException('Test download cancelled.', 'AbortError'))
          }, { once: true })
        })
      }
      const reopened = store(update, { transport: { fetchVerified } })
      const abort = new AbortController()
      const run = runner(reopened)
      const preparing = expect(reopened.prepare(request(abort.signal), run)).rejects.toMatchObject({ name: 'AbortError' })
      const running = await started.promise
      abort.abort()
      await preparing
      await stopped.promise
      expect(running.aborted).toBe(true)
      expect(run).not.toHaveBeenCalled()
      await reopened.close()
    }

    if (fault === 'damaged-active') {
      const reopened = store(update)
      const fresh = await reopened.prepare(request(), runner(reopened))
      expect(fresh.version).toBe('2.0')
      await writeFile(fresh.exe, update.contents.replace('new-release', 'bad-release'))
      await expect(reopened.current('ffmpeg')).resolves.toEqual(previous)
      expect(reopened.isApprovedExecutable(fresh.exe)).toBe(false)
      await reopened.close()

      const fetchVerified = vi.fn<Transport['fetchVerified']>(async () => { throw new Error('Offline') })
      const offline = store(update, { transport: { fetchVerified } })
      const run = runner(offline)
      await expect(offline.prepare(request(), run)).resolves.toEqual(previous)
      expect(fetchVerified).not.toHaveBeenCalled()
      expect(run).toHaveBeenCalledTimes(2)
    }

    const restarted = store(update)
    const ready = await restarted.current('ffmpeg')
    expect(ready).toEqual(previous)
    expect(await readLabel(previous.exe)).toBe('last-good')
    expect(await readFile(first, 'utf8')).toBe(original.contents)
    expect(await readFile(second, 'utf8')).toBe(update.contents)
  })

  it('checks a complete version left before pointer replacement without a new transfer', async () => {
    const old = store()
    await old.prepare(request(), runner(old))
    await old.close()
    const orphan = join(home, 'tools', original.asset.target, 'ffmpeg', update.asset.sha256)
    await mkdir(orphan)
    await writeFile(join(orphan, 'ffmpeg'), update.contents, { mode: 0o700 })

    const fetchVerified = vi.fn<Transport['fetchVerified']>(async () => second)
    const restarted = store(update, { transport: { fetchVerified } })
    const run = runner(restarted)
    expect((await restarted.current('ffmpeg'))?.version).toBe('1.0')
    expect((await restarted.prepare(request(), run)).version).toBe('2.0')
    expect(fetchVerified).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(2)
    expect((await restarted.current('ffmpeg'))?.version).toBe('2.0')
  })

  it('activates a newly selected complete version after recovering an older installation', async () => {
    const firstHost = store()
    const lastGood = await firstHost.prepare(request(), runner(firstHost))
    await firstHost.close()

    const secondHost = store(update)
    const damaged = await secondHost.prepare(request(), runner(secondHost))
    expect(damaged.version).toBe('2.0')
    await writeFile(damaged.exe, update.contents.replace('new-release', 'bad-release'))
    await secondHost.close()

    const newer = fixture('3.0', 'completed-update')
    const directory = join(home, 'tools', newer.asset.target, 'ffmpeg', newer.asset.sha256)
    await mkdir(directory)
    await writeFile(join(directory, 'ffmpeg'), newer.contents, { mode: 0o700 })
    const fetchVerified = vi.fn<Transport['fetchVerified']>(async () => { throw new Error('Offline') })
    const restarted = store(newer, { transport: { fetchVerified } })
    await expect(restarted.current('ffmpeg')).resolves.toEqual(lastGood)

    const run = runner(restarted)
    const ready = await restarted.prepare(request(), run)
    expect(ready.version).toBe('3.0')
    expect(fetchVerified).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(2)
    await expect(restarted.current('ffmpeg')).resolves.toEqual(ready)

    await writeFile(ready.exe, newer.contents.replace('completed-update', 'corrupted-update'))
    await expect(restarted.current('ffmpeg')).resolves.toEqual(lastGood)
  })

  it('rejects a staged executable with changed bytes before dispatch', async () => {
    const forged: Stage = async (asset, _archive, dir, run, signal) => {
      const exe = join(dir, 'ffmpeg')
      await writeFile(exe, original.contents.replace('last-good', 'bad-bytes'), { mode: 0o700 })
      await run(exe, ['-version'], dir, {}, signal)
      return { id: asset.id, exe, version: asset.version, origin: 'managed' }
    }
    const installed = store(original, { stage: forged })
    const run = runner(installed)
    await expect(installed.prepare(request(), run)).rejects.toMatchObject({ code: 'MANAGED_TOOL_CHECK_FAILED' })
    expect(run).not.toHaveBeenCalled()
    await expect(installed.current('ffmpeg')).resolves.toBeUndefined()
  })
})
