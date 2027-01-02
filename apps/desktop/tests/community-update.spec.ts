import { EventEmitter } from 'node:events'
import type { ClientRequest } from 'electron'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CancellationToken } from 'electron-updater/out/types.js'
import { NsisUpdater } from 'electron-updater/out/NsisUpdater.js'
import { afterEach, expect, it, vi } from 'vitest'
import { COMMUNITY_PREVIEW_APP_ID, communityIdentity } from '../src/community.ts'
import { DesktopUpdateHttpExecutor } from '../src/updates/electron-updater/http-executor.ts'
import { DesktopUpdateCoordinator } from '../src/update-coordinator.ts'
import { CommunityUpdates, type CommunitySource, type Release } from '../src/community-update.ts'
import { activeCatalog, refreshCatalog } from '../../../packages/skill/tool-cn-mirror/src/catalog.ts'
import { builtinCatalogs } from '../../../packages/skill/tool-cn-mirror/src/builtin.ts'

vi.mock('electron', () => ({ app: { isPackaged: false } }))
vi.mock('electron-updater', () => ({ default: { autoUpdater: {} } }))
const catalogKeys = await vi.hoisted(async () => (await import('node:crypto')).generateKeyPairSync('ed25519'))
vi.mock('../../../packages/skill/tool-cn-mirror/src/builtin.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../../packages/skill/tool-cn-mirror/src/builtin.ts')>(),
  catalogPublicKeys: new Map([['fixture', catalogKeys.publicKey]]),
  catalogFeeds: { 'win32-x64': 'https://tools.example/catalog' },
}))

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const identity = communityIdentity(COMMUNITY_PREVIEW_APP_ID)!
const installed = '1.0.0-rc.1'
const version = '1.0.0-rc.2'
const target = 'win32-x64'
const source: CommunitySource = {
  feed: 'https://updates.example/preview.json', keyId: 'fixture', publicKey,
  publisher: 'a'.repeat(64), page: 'https://updates.example/download',
}
const metadata = { appId: identity.appId, channel: identity.channel, target, version, url: 'https://updates.example/setup.exe' }
const bytes = 'inert fixture'
const homes: string[] = []
const coordinators: DesktopUpdateCoordinator[] = []
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) coordinator.dispose()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

async function directory() {
  const home = await mkdtemp(join(tmpdir(), 'community-updates-'))
  homes.push(home)
  return home
}

// Negative fixtures include deliberately expired, foreign and malformed metadata.
async function signFixture(file: string, meta: Omit<Release, 'bytes' | 'sha256'>, expiresAt: number, keyId: string, key: KeyObject) {
  const data = await readFile(file)
  const release = { ...meta, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  const sha512 = createHash('sha512').update(data).digest('base64')
  const payload = Buffer.from(JSON.stringify({ format: 'dsh-community-release-v1', expiresAt, sha512, release }))
  return { keyId, payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') }
}

async function fixture(config?: CommunitySource) {
  const home = await directory()
  const file = join(home, 'setup.exe')
  await writeFile(file, bytes)
  const envelope = await signFixture(file, metadata, Date.now() + 60_000, 'fixture', privateKey)
  const request = vi.fn(async () => Response.json(envelope))
  vi.stubGlobal('fetch', request)
  const appUpdateConfigPath = join(home, 'app-update.yml')
  await writeFile(appUpdateConfigPath, 'updaterCacheDirName: dsh-community-preview-updater\nprovider: generic\nurl: https://foreign.example/\n')
  const forbidden = () => { throw new Error('fixture must never quit or launch') }
  const updater = new NsisUpdater(undefined, {
    appUpdateConfigPath, version: installed, name: identity.productName, isPackaged: true,
    userDataPath: home, baseCachePath: home, whenReady: async () => {}, onQuit: forbidden, quit: forbidden, relaunch: forbidden,
  })
  updater.logger = null
  const download = vi.fn(async (_url: URL, destination: string) => { await writeFile(destination, bytes); return destination })
  Object.assign(updater, { httpExecutor: { download } })
  const install = vi.spyOn(updater, 'quitAndInstall').mockImplementation(() => {})
  const confirm = vi.fn(async () => true)
  const policy = new CommunityUpdates(identity, target, config)
  const coordinator = new DesktopUpdateCoordinator(state => state, confirm, updater, () => true, () => installed,
    undefined, 'stable', undefined, undefined, policy)
  coordinators.push(coordinator)
  const pending = join(home, 'dsh-community-preview-updater', 'pending', 'setup.exe')
  return { coordinator, request, install, confirm, updater, file, policy, envelope, download, pending }
}

it('never checks a packaged generic feed when the build has no community trust', async () => {
  const f = await fixture()
  expect(f.policy.enabled).toBe(false)
  expect(f.policy.manualPage).toBeUndefined()
  await f.coordinator.check(true)
  expect(f.request).not.toHaveBeenCalled()
  expect(f.download).not.toHaveBeenCalled()
  expect(f.install).not.toHaveBeenCalled()
})

it('offers only a build-approved page when publisher proof is missing', async () => {
  const f = await fixture({ ...source, publisher: undefined })
  expect(f.policy.updateDecision(f.envelope, installed, target)).toBe('manual')
  expect(f.policy.manualPage).toBe(source.page)
  await f.coordinator.check(true)
  expect(f.download).not.toHaveBeenCalled()
})

it('passes a signed N+1 through the real updater after a separate restart confirmation', async () => {
  const f = await fixture(source)
  const proof = vi.spyOn(f.policy, 'verifyPublisher').mockResolvedValue(true)
  expect(await f.coordinator.check()).toEqual({ phase: 'available', version })
  expect(f.request).toHaveBeenCalledWith(source.feed, expect.objectContaining({ redirect: 'error', credentials: 'omit' }))
  expect(f.download).not.toHaveBeenCalled()
  expect(await f.coordinator.download(version)).toEqual({ phase: 'ready', version })
  expect(f.download.mock.calls[0]?.[0].href).toBe(metadata.url)
  expect(f.install).not.toHaveBeenCalled()
  expect(await f.coordinator.install(version)).toMatchObject({ phase: 'installing' })
  expect(proof).toHaveBeenCalledTimes(2)
  expect(f.confirm).toHaveBeenCalledOnce()
  expect(f.install).toHaveBeenCalledOnce()
})

it.each(['foreign-app', 'old', 'wrong-arch', 'wrong-channel', 'bad-signature', 'catalog-key', 'expired', 'foreign-origin', 'offline'])(
  'rejects %s before downloading', async (scenario) => {
    const f = await fixture(source)
    const record: Omit<Release, 'bytes' | 'sha256'> = { ...metadata }
    if (scenario === 'old') record.version = installed
    if (scenario === 'wrong-arch') record.target = 'darwin-arm64'
    if (scenario === 'wrong-channel') record.channel = 'stable'
    if (scenario === 'foreign-app') record.appId = 'other.example'
    if (scenario === 'foreign-origin') record.url = 'https://foreign.example/setup.exe'
    const expires = Date.now() + (scenario === 'expired' ? -1000 : 60_000)
    const signed = await signFixture(f.file, record, expires, 'fixture', scenario === 'catalog-key' ? catalogKeys.privateKey : privateKey)
    if (scenario === 'bad-signature') signed.signature = '!'
    if (scenario === 'offline') f.request.mockRejectedValue(new Error('offline'))
    else f.request.mockImplementation(async () => Response.json(signed))
    expect((await f.coordinator.check()).phase).not.toBe('available')
    await expect(f.coordinator.download(version)).rejects.toThrow()
    expect(f.download).not.toHaveBeenCalled()
    expect(f.install).not.toHaveBeenCalled()
  },
)

it.each(['unsigned', 'tampered', 'cancelled', 'stale-generation', 'expired'])('keeps N for %s', async (scenario) => {
  const f = await fixture(source)
  if (scenario !== 'unsigned') vi.spyOn(f.policy, 'verifyPublisher').mockResolvedValue(true)
  await f.coordinator.check()
  const downloaded = await f.coordinator.download(version)
  if (scenario === 'unsigned') expect(downloaded.phase).toBe('error')
  else {
    expect(downloaded.phase).toBe('ready')
    if (scenario === 'cancelled') f.confirm.mockResolvedValue(false)
    if (scenario === 'tampered') f.confirm.mockImplementation(async () => { await writeFile(f.pending, 'other fixture'); return true })
    if (scenario === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
    await f.coordinator.install(version, scenario === 'stale-generation' ? -1 : f.coordinator.revision)
    if (scenario === 'cancelled') expect(f.coordinator.state.phase).toBe('idle')
    if (scenario === 'expired' || scenario === 'tampered' || scenario === 'cancelled') {
      await expect(f.coordinator.install(version)).rejects.toThrow(/not ready/u)
    }
  }
  expect(f.install).not.toHaveBeenCalled()
})

it('retains the highest compatible signed catalog on restart, rollback, tampering, or network failure', async () => {
  const home = await directory()
  const [asset, ...otherAssets] = builtinCatalogs[target].assets
  if (!asset) throw new Error('Missing bundled tool catalog')
  const catalog = (revision: number, sha256 = asset.sha256) => {
    const payload = Buffer.from(JSON.stringify({ revision, assets: [{ ...asset, sha256 }, ...otherAssets] }))
    return { payload: payload.toString('base64'), keyId: 'fixture', signature: sign(null, payload, catalogKeys.privateKey).toString('base64') }
  }
  const request = vi.fn(async () => Response.json(catalog(5)))
  vi.stubGlobal('fetch', request)
  const refresh = async () => refreshCatalog(home, target, new AbortController().signal)
  expect(activeCatalog(home, target).revision).toBe(builtinCatalogs[target].revision)
  await refresh()
  expect(activeCatalog(home, target).revision).toBe(5)
  for (const entry of [catalog(4), { ...catalog(7), signature: catalog(6).signature }, catalog(8, '0'.repeat(64))]) {
    request.mockImplementationOnce(async () => Response.json(entry))
    await refresh()
    expect(activeCatalog(home, target).revision).toBe(5)
  }
  request.mockRejectedValueOnce(new Error('offline'))
  await refresh()
  expect(activeCatalog(home, target).revision).toBe(5)
  expect(activeCatalog(home, 'darwin-arm64').revision).toBe(builtinCatalogs['darwin-arm64'].revision)
  expect(await readFile(join(home, 'catalog-win32-x64.json'), 'utf8')).toContain(catalog(5).signature)
})

it('does not switch the build identity when upstream settings request another channel', async () => {
  const f = await fixture(source)
  const persist = vi.fn()
  expect(f.updater.channel).toBe('preview')
  expect(f.updater.allowDowngrade).toBe(false)
  expect(await f.coordinator.switchChannel('nightly', persist)).toBe('unchanged')
  expect(persist).not.toHaveBeenCalled()
  expect(f.updater.channel).toBe('preview')
})

it('discards a cancelled transfer even if publisher verification finishes later', async () => {
  const f = await fixture(source)
  const verifying = Promise.withResolvers<boolean>()
  const proof = Promise.withResolvers<boolean>()
  vi.spyOn(f.policy, 'verifyPublisher').mockImplementation(async () => { verifying.resolve(true); return proof.promise })
  await f.coordinator.check()
  const revision = f.coordinator.revision
  const download = f.coordinator.download(version)
  await verifying.promise
  f.coordinator.cancelDownload()
  expect(f.coordinator.state.phase).toBe('idle')
  proof.resolve(true)
  expect((await download).phase).toBe('idle')
  await f.coordinator.install(version, revision)
  expect(f.install).not.toHaveBeenCalled()
  expect(f.policy.candidate).toBeUndefined()
  await expect(readFile(f.pending)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['redirect', 'location'])('stops the real download on %s without making a second request', async (kind) => {
  const executor = new DesktopUpdateHttpExecutor(1000, undefined, false)
  const destination = join(await directory(), 'setup.exe')
  const foreign = 'https://foreign.example/setup.exe'
  const requests = vi.spyOn(executor, 'createRequest').mockImplementation((_options, receive) => {
    const request = Object.assign(new EventEmitter(), {
      abort() { request.emit('abort') },
      end() {
        if (requests.mock.calls.length > 1) {
          request.emit('error', new Error('unexpected second request'))
          return
        }
        if (kind === 'redirect') request.emit('redirect', 302, 'GET', foreign)
        else {
          const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: { location: foreign } })
          request.emit('response', response)
          response.emit('end')
        }
      },
    })
    request.on('response', receive)
    return request as object as ClientRequest
  })
  const download = executor.download(new URL(metadata.url), destination, { cancellationToken: new CancellationToken() })
  await expect(download).rejects.toThrow()
  expect(requests).toHaveBeenCalledOnce()
})

it.each(['before-download', 'after-failure'])('automatically discovers a new release when the old signature expires %s', async (when) => {
  const f = await fixture(source)
  await f.coordinator.check()
  const revision = f.coordinator.revision
  if (when === 'after-failure') {
    f.download.mockRejectedValueOnce(new Error('offline'))
    expect(await f.coordinator.download(version)).toMatchObject({ phase: 'error', version })
  }
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
  if (when === 'before-download') {
    const failure = await f.coordinator.download(version)
    expect(failure.phase).toBe('error')
    expect(failure.version).toBeUndefined()
    expect(f.download).not.toHaveBeenCalled()
  }
  const next = '1.0.0-rc.3'
  const fresh = await signFixture(f.file, { ...metadata, version: next }, Date.now() + 60_000, 'fixture', privateKey)
  f.request.mockResolvedValueOnce(Response.json(fresh))
  expect(await f.coordinator.check()).toEqual({ phase: 'available', version: next })
  expect(f.coordinator.revision).toBeGreaterThan(revision)
  expect(f.install).not.toHaveBeenCalled()
})

it('accepts Mac update metadata only for a ZIP and rejects an unsigned artifact', async () => {
  const f = await fixture(source)
  const mac = 'darwin-arm64'
  const policy = new CommunityUpdates(identity, mac, { ...source, publisher: 'TEAM000000' })
  for (const extension of ['dmg', 'zip']) {
    const url = 'https://updates.example/arm64.' + extension
    const envelope = await signFixture(f.file, { ...metadata, target: mac, url }, Date.now() + 60_000, 'fixture', privateKey)
    expect(policy.updateDecision(envelope, installed, mac)).toBe(extension === 'zip' ? 'verify-platform' : 'skip')
  }
  expect(await policy.canInstall(policy.candidate!, f.file)).toBe(false)
})

it('rejects a preview version even with an otherwise valid stable identity', async () => {
  const f = await fixture(source)
  const stable = communityIdentity('org.dshcommunity.desktop')!
  const policy = new CommunityUpdates(stable, target, source)
  const record = { ...metadata, appId: stable.appId, channel: stable.channel }
  const envelope = await signFixture(f.file, record, Date.now() + 60_000, 'fixture', privateKey)
  expect(policy.updateDecision(envelope, '0.9.0', target)).toBe('skip')
  expect(policy.candidate).toBeUndefined()
})

it('does not replace trusted metadata with a cancelled refresh', async () => {
  const home = await directory()
  const controller = new AbortController()
  const payload = Buffer.from(JSON.stringify({ revision: 10, assets: builtinCatalogs[target].assets }))
  vi.stubGlobal('fetch', async () => {
    controller.abort()
    return Response.json({ keyId: 'fixture', payload: payload.toString('base64'), signature: sign(null, payload, catalogKeys.privateKey).toString('base64') })
  })
  await refreshCatalog(home, target, controller.signal)
  expect(activeCatalog(home, target).revision).toBe(builtinCatalogs[target].revision)
})

it('supports fallbackFeeds and approved HTTPS CDN redirect origins while still blocking unapproved origins', async () => {
  const cdnSource: CommunitySource = {
    ...source,
    fallbackFeeds: ['https://cdn.updates.example/preview.json'],
    allowedOrigins: ['https://cdn.updates.example'],
  }
  const cdnUrl = 'https://cdn.updates.example/setup.exe'
  const f = await fixture(cdnSource)
  const proof = vi.spyOn(f.policy, 'verifyPublisher').mockResolvedValue(true)
  const signedOnCdn = await signFixture(f.file, { ...metadata, url: cdnUrl }, Date.now() + 60_000, 'fixture', privateKey)

  f.request
    .mockRejectedValueOnce(new Error('primary feed unreachable'))
    .mockResolvedValueOnce(Response.json(signedOnCdn))

  expect(await f.coordinator.check()).toEqual({ phase: 'available', version })
  expect(f.request).toHaveBeenCalledTimes(2)
  expect(await f.coordinator.download(version)).toEqual({ phase: 'ready', version })
  expect(proof).toHaveBeenCalledOnce()

  // Approved CDN redirect origin succeeds on redirect, whereas foreign origin still aborts immediately.
  const allowedOrigins = f.policy.approvedRedirectOrigins!
  expect(allowedOrigins.has('https://cdn.updates.example')).toBe(true)
  const executor = new DesktopUpdateHttpExecutor(1000, undefined, false, allowedOrigins)
  const dest = join(await directory(), 'setup.exe')
  const requests = vi.spyOn(executor, 'createRequest')
  requests.mockImplementation((options, receive) => {
    const request = Object.assign(new EventEmitter(), {
      abort() { request.emit('abort') },
      end() {
        if (options.hostname === 'updates.example') {
          request.emit('redirect', 302, 'GET', 'https://unapproved-cdn.example/setup.exe')
          return
        }
        receive({ statusCode: 200, headers: {} })
      },
    })
    return request as object as ClientRequest
  })
  await expect(executor.download(new URL(metadata.url), dest, { cancellationToken: new CancellationToken() }))
    .rejects.toThrow(/unapproved origin/u)
  expect(requests).toHaveBeenCalledOnce()
})
