/** Community signing selection and inspection of final Desktop files. */
import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import desktopManifest from '../../apps/desktop/package.json' with { type: 'json' }
import { communityBuildEnv, signedCommunityBuildEnv, validateDesktopPackageEnvironment } from '../../apps/desktop/scripts/desktop-package-environment.mjs'
import { createElectronBuilderConfig } from '../../apps/desktop/scripts/electron-builder-config.mjs'
import { parseDesktopPackageInvocation } from '../../apps/desktop/scripts/package-target.ts'
import { communityInstallerDefines } from '../../apps/desktop/scripts/windows-directory-installer.mjs'
import * as approval from '../../apps/desktop/scripts/community-release.ts'
import { communitySources, CommunityUpdates } from '../../apps/desktop/src/community-update.ts'
import { communityChannels } from '../../apps/desktop/src/community.ts'
import * as cuaPayload from '../cua-helper/payload.ts'
import { primaryRuntimePayloadDigest } from '../primary-runtime/prepare.ts'
import lock from '../primary-runtime/lock.json' with { type: 'json' }
import * as native from './release-native.ts'
import { signRelease } from './sign-release.ts'
import { inspectRelease } from './release-check.ts'

const windowsHost = process.platform === 'win32'
const targets = [['mac-arm64', 'darwin', 'arm64'], ['win-x64', 'win32', 'x64']] as const

it.each(targets)('selects a signed channel explicitly for %s and blocks unapproved credentials', (target, platform, arch) => {
  for (const channel of ['preview', 'stable'] as const) {
    const args = [target, '--community', '--channel', channel]
    expect(parseDesktopPackageInvocation([...args, '--check'], platform, arch)).toMatchObject({ channel, unsigned: false })
    expect(() => parseDesktopPackageInvocation(args, platform, arch)).toThrow(/build-version/u)
    expect(() => signedCommunityBuildEnv({}, target, channel, '1.0.0')).toThrow(/trust/u)
  }
  for (const extra of [[], ['--channel', 'nightly'], ['--channel', 'stable', '--unsigned'], ['--channel', 'preview', '--channel', 'stable'],
    ['--channel', 'preview', '--prepare-only'], ['--channel', 'preview', '--skip-notarization']]) {
    expect(() => parseDesktopPackageInvocation([target, '--community', '--check', ...extra], platform, arch)).toThrow()
  }
  expect(() => parseDesktopPackageInvocation([target, '--channel', 'preview'], platform, arch)).toThrow()
  const unsigned = communityBuildEnv({}, target)
  const bypass = { ...unsigned, DSH_DESKTOP_APP_ID: 'org.dshcommunity.desktop' }
  expect(() => { validateDesktopPackageEnvironment(bypass, { platform, arch }, { unsigned: true }) }).toThrow()
  expect(() => createElectronBuilderConfig(bypass)).toThrow()
  expect(() => createElectronBuilderConfig({ ...bypass, DSH_DESKTOP_UNSIGNED: '0' })).toThrow()
  expect(createElectronBuilderConfig(unsigned).extraResources.map(entry => entry.to)).toEqual(
    expect.arrayContaining(['notices/LICENSE', 'notices/LICENSE.cn-mirror', 'notices/THIRD_PARTY_NOTICES.md']))
})

it('keeps both Windows data cleanup targets under the selected channel and skips command registration', async () => {
  const cleanup = await readFile('apps/desktop/installer/uninstall.nsh', 'utf8')
  for (const suffix of ['', '.preview']) {
    const channel = suffix ? 'preview' : 'stable'
    const scheme = suffix ? 'dsh-community-preview' : 'dsh-community'
    const defines = communityInstallerDefines('org.dshcommunity.desktop' + suffix)
    expect(defines).toContain('DSH_COMMUNITY_CHANNEL "' + channel + '"')
    expect(defines).toContain('DSH_PROTOCOL_KEY "Software\\Classes\\' + scheme + '"')
    expect(defines).toContain('DSH_COMMUNITY_CACHE "' + scheme + '-updater"')
  }
  const section = cleanup.split('Function un.CleanData')[1]?.split('!ifdef DSH_COMMUNITY_CHANNEL')[1]?.split('!else')[0]
  expect(section?.match(/StrCpy \$UnTarget .+/gu)).toEqual([
    'StrCpy $UnTarget "${DSH_ROAMING_DATA_ROOT}\\DSHCommunity\\${DSH_COMMUNITY_CHANNEL}\\electron"',
    'StrCpy $UnTarget "${DSH_LOCAL_DATA_ROOT}\\${DSH_COMMUNITY_CACHE}"',
  ])
  expect(cleanup).toContain('StrCpy $UnSkipCommand "-SkipCommand"')
})

it('reads nested slash-separated entries from a real Desktop ASAR and rejects absent files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-asar-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const desktop = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))
  const builder = createRequire(desktop.resolve('app-builder-lib/package.json'))
  const asar = builder('@electron/asar') as { createPackage(source: string, archive: string): Promise<void> }
  const source = join(root, 'source')
  const archive = join(root, 'app.asar')
  const entry = 'dsh/node_modules/@deepseek-ai/dsh-tool-cn-mirror/lib/index.js'
  await mkdir(dirname(join(source, entry)), { recursive: true })
  await writeFile(join(source, entry), 'plugin')
  await asar.createPackage(source, archive)
  expect(native.archiveFile(archive, entry).toString()).toBe('plugin')
  expect(() => native.archiveFile(archive, 'dsh/lib/missing.js')).toThrow()
})

it('blocks an unknown file even if renamed to a signed installer and reports its actual bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-check-'))
  try {
    const path = join(root, 'dsh-community-1.0.0-win-x64.exe')
    await writeFile(path, 'fixture')
    expect(await inspectRelease(path)).toMatchObject({ trust: 'blocked', bytes: 7, sha256: createHash('sha256').update('fixture').digest('hex') })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function syntheticRelease(windows = false, wrongCpu?: 'cua' | 'capture') {
  const root = await mkdtemp(join(tmpdir(), 'community-release-'))
  onTestFinished(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  })
  const platform = windows ? 'win32' : 'darwin'
  const arch = windows ? 'x64' : 'arm64'
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform }, arch: { value: arch } }))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const identity = communityChannels.stable
  const target = platform + '-' + arch
  const version = '1.0.0'
  const file = join(root, windows ? 'dsh-community-1.0.0-win-x64.exe' : 'dsh-community-1.0.0-mac-arm64.zip')
  const resources = join(root, 'Resources')
  const executable = join(root, identity.productName)
  const source = { keyId: 'fixture', publicKey, feed: 'https://updates.example/feed', publisher: windows ? 'a'.repeat(64) : 'TEAMID1234' }
  vi.spyOn(communitySources, 'get').mockReturnValue(source)
  const metadata = { appId: identity.appId, target, channel: identity.channel, version, url: 'https://updates.example/app.' + (windows ? 'exe' : 'zip') }
  const runtime = {
    desktopVersion: version, platform, arch, python: lock.pythonVersion, node: lock.nodeVersion, pnpm: '11.28.5',
    pythonPackages: lock.pythonPackages, payloadDigest: primaryRuntimePayloadDigest(windows ? 'win-x64' : 'mac-arm64', lock, '11.28.5'),
  }
  const update = { provider: 'generic', url: source.feed, updaterCacheDirName: identity.scheme + '-updater' }
  const manifest = {
    name: identity.scheme, dshDesktopAppId: identity.appId, version, dshBuildCommit: 'a'.repeat(40),
    dshBuildDirty: false, dshCommunityUpdates: true,
  }
  const write = async (path: string, contents: Buffer | string) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, contents)
  }
  await write(file, 'inert synthetic file')
  vi.spyOn(native, 'openInstaller').mockResolvedValue({ resources, executable, bundle: root, [Symbol.asyncDispose]: async () => {} })
  vi.spyOn(native, 'archiveFile').mockImplementation((_file, entry) => {
    if (entry === 'package.json') return Buffer.from(JSON.stringify(manifest))
    if (entry === 'dsh/desktop-runtime.json') return Buffer.from(JSON.stringify({
      platform: runtime.platform, arch: runtime.arch, release: { version, nodeVersion: runtime.node, pnpmVersion: runtime.pnpm },
    }))
    return Buffer.from('plugin')
  })
  const publisher = vi.spyOn(native, 'verifyApplication').mockResolvedValue(undefined)
  const material = { assets: root, notices: approval.communityNotices, update, signingIdentity: 'Example', publisher: source.publisher }
  const review = vi.spyOn(approval, 'communityRelease').mockReturnValue(material)
  for (const { from, to } of material.notices) await write(join(resources, to), await readFile(from))
  await write(join(root, 'icon-windows.png'), 'icon')
  await write(join(resources, 'icon.png'), 'icon')
  await write(join(resources, 'app-update.yml'), JSON.stringify(update))
  if (windows) {
    await write(join(root, 'tray-windows.ico'), 'tray')
    await write(join(resources, 'tray.ico'), 'tray')
  }
  const primary = join(resources, 'runtime/primary-runtime')
  await write(join(primary, 'runtime.json'), JSON.stringify(runtime))
  await write(join(primary, 'dependencies/pnpm/bin/pnpm.mjs'), 'pnpm')
  const unpacked = join(resources, 'app.asar.unpacked')
  const helper = join(unpacked, 'dsh/node_modules/@deepseek-ai/dsh-cua-animations/native/bin', target,
    windows ? 'dsh-cua-animator.exe' : 'dsh-cua-animator')
  const header = Buffer.from('cffaedfe0c000001', 'hex')
  const pe = Buffer.alloc(128)
  pe.writeUInt16LE(0x5a4d)
  pe.writeUInt32LE(64, 60)
  pe.writeUInt32LE(0x4550, 64)
  pe.writeUInt16LE(0x8664, 68)
  const bin = join(unpacked, 'dsh/node_modules/@deepseek-ai', windows ? 'dsh-cua-windows/native/bin/win-x64' : 'dsh-cua-macos/native/bin/darwin-arm64')
  let cua = join(bin, 'dsh-cua-windows.exe')
  let capture = join(bin, 'dsh-app-cast-helper.exe')
  if (windows) {
    await write(cua, wrongCpu === 'cua' ? header : pe)
    await write(capture, wrongCpu === 'capture' ? header : pe)
  } else {
    const stage = join(root, cuaPayload.CUA_APPLICATION)
    await mkdir(bin, { recursive: true })
    for (const path of ['Info.plist', 'Resources/DSHComputerUse.icns', '_CodeSignature/CodeResources']) await write(join(stage, 'Contents', path), 'fixture')
    const main = 'Contents/MacOS/dsh-cua-native'
    const child = 'Contents/Helpers/dsh-app-cast-helper'
    await write(join(stage, main), wrongCpu === 'cua' ? pe : header)
    await write(join(stage, child), wrongCpu === 'capture' ? pe : header)
    let payload = stage
    if (windowsHost) {
      // Windows cannot represent the POSIX execute bits required by the macOS receipt.
      vi.spyOn(cuaPayload, 'readCuaApplication').mockReturnValue({ application: stage, bundle: 'a'.repeat(64) })
    } else {
      for (const name of [main, child]) await chmod(join(stage, name), 0o755)
      payload = join(bin, cuaPayload.sealCuaApplication(bin, stage), cuaPayload.CUA_APPLICATION)
    }
    cua = join(payload, main)
    capture = join(payload, child)
  }
  for (const path of [
    executable, helper, join(primary, windows ? 'dependencies/node/bin/node.exe' : 'dependencies/node/bin/node'),
    join(primary, windows ? 'dependencies/python/python.exe' : 'dependencies/python/bin/python3.12'),
    ...['shared-texture-hop', 'shared-texture-ingress', 'frame-forwarding'].map(name => join(unpacked, 'lib/native', target, name + '.node')),
  ]) await write(path, windows ? pe : header)
  return { file, publisher, metadata, privateKey, manifest, resources, helper, executable, review, identity, cua, capture }
}

it.each(['untrusted', 'missing-notices', 'wrong-product', 'wrong-host', 'missing-helper', 'wrong-cpu', 'foreign-feed', 'missing-approval', 'wrong-version', 'dirty'])(
  'blocks a stable archive with %s', async (scenario) => {
    const f = await syntheticRelease()
    if (scenario === 'untrusted') f.publisher.mockRejectedValue(new Error('invalid signature'))
    if (scenario === 'missing-notices') await rm(join(f.resources, 'notices/LICENSE.cn-mirror'))
    if (scenario === 'wrong-product') f.manifest.dshDesktopAppId = 'com.deepseek.harness'
    if (scenario === 'wrong-host') vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    if (scenario === 'missing-helper') await rm(f.helper)
    if (scenario === 'wrong-cpu') await writeFile(f.executable, Buffer.from('cffaedfe07000001', 'hex'))
    if (scenario === 'foreign-feed') await writeFile(join(f.resources, 'app-update.yml'), 'url: https://foreign.example')
    if (scenario === 'missing-approval') f.review.mockImplementation(() => { throw new Error('no approval') })
    if (scenario === 'wrong-version') f.manifest.version = '1.0.1'
    if (scenario === 'dirty') f.manifest.dshBuildDirty = true
    expect((await inspectRelease(f.file)).trust).toBe('blocked')
    await expect(signRelease(f.file, f.metadata, Date.now() + 60_000, 'fixture', f.privateKey)).rejects.toThrow()
  },
)

it('binds metadata to inspected bytes, pinned signing key, target, identity and same-origin update URL', async () => {
  const f = await syntheticRelease()
  expect(await inspectRelease(f.file)).toMatchObject({ trust: 'verified', appId: f.metadata.appId, version: '1.0.0', target: f.metadata.target })
  const expires = Date.now() + 60_000
  const signed = await signRelease(f.file, f.metadata, expires, 'fixture', f.privateKey)
  const policy = new CommunityUpdates(f.identity, f.metadata.target)
  expect(policy.updateDecision(signed, '0.9.0', f.metadata.target)).toBe('verify-platform')
  for (const invalid of [{ version: '2.0.0' }, { target: 'win32-x64' }, { channel: 'preview' }, { url: 'https://foreign.example/setup.zip' }]) {
    await expect(signRelease(f.file, { ...f.metadata, ...invalid }, expires, 'fixture', f.privateKey)).rejects.toThrow()
  }
  await expect(signRelease(f.file, f.metadata, expires, 'fixture', generateKeyPairSync('ed25519').privateKey)).rejects.toThrow()
})

it('requires the Windows native helper and platform verification after extracting the x64 payload', async () => {
  const f = await syntheticRelease(true)
  expect(await inspectRelease(f.file)).toMatchObject({ trust: 'verified', target: 'win32-x64' })
  const copy = vi.mocked(native.openInstaller).mock.calls[0]![0]
  expect(copy).not.toBe(f.file)
  expect(basename(copy)).toBe(basename(f.file))
  expect(f.publisher).toHaveBeenCalledWith(copy, 'exe', expect.anything(), f.identity, '1.0.0',
    expect.objectContaining({ publisher: 'a'.repeat(64) }))
  f.publisher.mockRejectedValueOnce(new Error('unexpected signer'))
  expect((await inspectRelease(f.file)).trust).toBe('blocked')
  await rm(f.cua)
  expect((await inspectRelease(f.file)).trust).toBe('blocked')
})

it('isolates a signed preview from ambient release and branding settings', async () => {
  const f = await syntheticRelease()
  const identity = communityChannels.preview
  f.review.mockReturnValue({
    assets: f.resources, publisher: 'TEAMID1234', signingIdentity: 'Example', notices: [],
    update: { provider: 'generic', url: 'https://updates.example/preview.json', updaterCacheDirName: identity.scheme + '-updater' },
  })
  const file = join(f.resources, 'fixture.env')
  await writeFile(file, 'DSH_DESKTOP_MACOS_TEAM_ID=TEAMID1234\nDSH_DESKTOP_MACOS_SIGNING_IDENTITY=Example\nAPPLE_KEYCHAIN_PROFILE=fixture\n')
  const parent = {
    DSH_COMMUNITY_SIGNING_FILE: file, DSH_DESKTOP_APP_ID: 'com.deepseek.harness', DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Official', DSH_PACKAGING_PRESET: 'production', DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
    DOWNLOAD_PROD_ORIGIN: 'https://example.test', GITHUB_TOKEN: 'fixture', APPLE_ID: 'user@example.test',
  }
  const environment = signedCommunityBuildEnv(parent, 'mac-arm64', 'preview', desktopManifest.version)
  expect(environment).toMatchObject({
    DSH_CLIENT_TITLE: identity.productName, DSH_DESKTOP_APP_ID: identity.appId, DSH_CLIENT_BUILD_PROFILE: 'community',
    DSH_COMMUNITY_CHANNEL: 'preview', DSH_DESKTOP_UNSIGNED: '0', DSH_DESKTOP_BUILD_VERSION: desktopManifest.version,
  })
  const config = createElectronBuilderConfig(environment)
  expect(config).toMatchObject({
    publish: null, appId: identity.appId, productName: identity.productName,
    extraMetadata: { name: identity.scheme, dshCommunityUpdates: true },
  })
  expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
  for (const key of ['DSH_COMMUNITY_SIGNING_FILE', 'DSH_PACKAGING_PRESET', 'DSH_DESKTOP_AUTO_UPDATE_ENV', 'DOWNLOAD_PROD_ORIGIN', 'GITHUB_TOKEN', 'APPLE_ID']) {
    expect(environment).not.toHaveProperty(key)
  }
  await writeFile(file, 'DSH_DESKTOP_APP_ID=com.deepseek.harness')
  expect(() => signedCommunityBuildEnv(parent, 'mac-arm64', 'preview', desktopManifest.version)).toThrow(/unsupported setting/u)
})

it.each([
  ['macOS', 'cua'], ['macOS', 'capture'], ['Windows', 'cua'], ['Windows', 'capture'],
] as const)('rejects missing or foreign-architecture %s %s executables in the final payload', async (platform, component) => {
  const windows = platform === 'Windows'
  const sample = await syntheticRelease(windows)
  await rm(sample[component])
  expect((await inspectRelease(sample.file)).trust).toBe('blocked')
  const wrong = await syntheticRelease(windows, component)
  expect(await inspectRelease(wrong.file)).toMatchObject({ trust: 'blocked', reason: 'Unexpected binary architecture' })
})

it.each(['unchanged-dmg', 'different-content', 'zip'])('checks the private copy after a metadata change for %s', async (scenario) => {
  const f = await syntheticRelease()
  const path = scenario === 'zip' ? f.file : f.file.replace(/\.zip$/u, '.dmg')
  await writeFile(path, 'original')
  f.publisher.mockImplementationOnce(async (copy) => {
    const before = await lstat(copy, { bigint: true })
    if (scenario === 'different-content') {
      await writeFile(copy, 'modified')
      await utimes(copy, 2, before.mtime)
    } else {
      // Setting the existing mode is a no-op on Windows. Toggle the read-only bit and restore it.
      await chmod(copy, 0o400)
      await chmod(copy, Number(before.mode))
    }
  })
  const result = await inspectRelease(path)
  expect(result.trust).toBe(scenario === 'unchanged-dmg' ? 'verified' : 'blocked')
  if (scenario === 'zip') expect(result.reason).toBe('Snapshot changed during inspection')
  const copy = f.publisher.mock.calls[0]![0]
  expect(copy).not.toBe(path)
  expect(await readFile(path, 'utf8')).toBe('original')
  await expect(lstat(dirname(copy))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps the original DMG bytes isolated if the supplied path is replaced and restored during inspection', async () => {
  const f = await syntheticRelease()
  const path = f.file.replace(/\.zip$/u, '.dmg')
  const saved = path + '.saved'
  await writeFile(path, 'original')
  let observed = ''
  f.publisher.mockImplementationOnce(async (copy) => {
    await rename(path, saved)
    try {
      await writeFile(path, 'replaced')
      observed = await readFile(copy, 'utf8')
    } finally {
      await rm(path)
      await rename(saved, path)
    }
  })
  const result = await inspectRelease(path)
  expect(observed).toBe('original')
  expect(result).toMatchObject({ trust: 'blocked', sha256: createHash('sha256').update('original').digest('hex') })
  const copy = vi.mocked(native.openInstaller).mock.calls[0]![0]
  expect(f.publisher.mock.calls[0]![0]).toBe(copy)
  expect(basename(copy)).toBe(basename(path))
  await expect(lstat(copy)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['original', 'modified'])('blocks a rewritten source file with restored mtime and %s bytes', async (contents) => {
  const f = await syntheticRelease()
  const path = f.file.replace(/\.zip$/u, '.dmg')
  await writeFile(path, 'original')
  await utimes(path, 1, 1)
  f.publisher.mockImplementationOnce(async () => {
    await writeFile(path, contents)
    await utimes(path, 2, 1)
  })
  expect((await inspectRelease(path)).trust).toBe('blocked')
})
