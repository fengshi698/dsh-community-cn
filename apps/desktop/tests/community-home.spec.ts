import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { communityEnv, communityIdentity, communityPaths, initializeCommunityDesktop } from '../src/community.ts'
import { prepareDevelopmentState } from '../scripts/development-state.ts'
import { DesktopHostProcess } from '../src/host-process.ts'
import { resolveDesktopPaths } from '../src/paths.ts'

const stableId = 'org.dshcommunity.desktop'
const previewId = 'org.dshcommunity.desktop.preview'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-community-小王 A-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs() })
  return root
}

function file(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function snapshot(directory: string): object {
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name), 'utf8')]))
}

it('coexists with official profiles and preserves the caller PATH', async () => {
  const root = fixture()
  const appData = join(root, '应用数据')
  const officialHome = join(root, '.dsh')
  const officialUserData = join(appData, 'DeepSeek Harness')
  file(join(officialHome, 'profiles', 'desktop', 'settings.json'), '{"official":true}')
  file(join(officialUserData, 'desktop', 'locale.txt'), 'en-US')
  const officialHomeBefore = snapshot(officialHome)
  const officialElectronBefore = snapshot(officialUserData)
  const runtime = join(root, 'runtime')
  file(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'), `
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
appendFileSync(join(process.env.DSH_HOME, 'probe.txt'), process.env.PATH + '\\n')
process.send({ type: 'fatal', message: 'environment probe complete' }, () => process.disconnect())
`)
  const path = join(root, 'custom bin')
  const loginEnvironment = { DSH_HOME: officialHome, Dsh_Home: officialHome, PATH: path,
    DEEPSEEK_BASE_URL: 'https://legacy.example', DeepSeek_Base_Url: 'http://localhost' }
  vi.stubEnv('DSH_HOME', officialHome)
  const launch = async (id: string) => {
    let userData = officialUserData
    const app = {
      getPath: (name: string) => name === 'appData' ? appData : userData,
      setPath: (_name: string, path: string) => { userData = path },
      setAppUserModelId: vi.fn(),
    }
    const identity = communityIdentity(id)!
    const paths = initializeCommunityDesktop(app, identity)
    const environment = communityEnv(loginEnvironment, paths.home)
    const desktopPaths = resolveDesktopPaths(paths.home)
    file(join(desktopPaths.profile, 'settings.json'), '{"community":true}')
    file(join(userData, 'desktop', 'locale.txt'), 'zh-CN')
    const host = new DesktopHostProcess(process.execPath, runtime, desktopPaths.profile, {
      environment: loginEnvironment, communityHome: paths.home,
    })
    try { await expect(host.start()).rejects.toThrow('environment probe complete') }
    finally { await host.stop() }
    return { paths, environment, userData }
  }
  const first = await launch(previewId)
  const second = await launch(previewId)
  const stable = await launch(stableId)
  expect(first.paths).toEqual(second.paths)
  expect(first.paths).toEqual(communityPaths(appData, 'preview'))
  expect(first.userData).toBe(join(appData, 'DSHCommunity', 'preview', 'electron'))
  expect(first.environment).toEqual({ DSH_HOME: join(appData, 'DSHCommunity', 'preview', 'home'), PATH: path })
  expect(loginEnvironment.DEEPSEEK_BASE_URL).toBe('https://legacy.example')
  expect(stable.paths).toEqual(communityPaths(appData, 'stable'))
  expect(stable.paths.home).not.toBe(first.paths.home)
  expect(readFileSync(join(first.paths.home, 'probe.txt'), 'utf8')).toBe(`${path}\n${path}\n`)
  expect(readFileSync(join(stable.paths.home, 'probe.txt'), 'utf8')).toBe(`${path}\n`)
  expect(snapshot(officialHome)).toEqual(officialHomeBefore)
  expect(snapshot(officialUserData)).toEqual(officialElectronBefore)
})

it('bypasses both official home overrides and old state migrations for community development', () => {
  const root = fixture()
  const appData = join(root, '应用数据')
  const officialHome = join(root, '.dsh')
  const local = join(root, '.desktop-build', 'development', 'home', 'development-data')
  file(local, 'existing development data')
  expect(prepareDevelopmentState(root, {
    DSH_DESKTOP_APP_ID: previewId, DSH_HOME: officialHome, DSH_DESKTOP_USER_DATA_DIR: join(root, 'official electron'),
  }, officialHome, appData)).toEqual(communityPaths(appData, 'preview'))
  expect(readdirSync(root)).toEqual(['.desktop-build'])
  expect(readFileSync(local, 'utf8')).toBe('existing development data')
})

it.each([
  [stableId, 'stable', 'dsh-community', 'DSH Community'],
  [previewId, 'preview', 'dsh-community-preview', 'DSH Community Preview'],
])('packages %s with its own registration and updater cache', async (id, channel, scheme, productName) => {
  const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
  const { communityInstallerDefines } = await import('../scripts/windows-directory-installer.mjs')
  const { AppInfo, Packager } = await import('app-builder-lib')
  const local = { DSH_DESKTOP_APP_ID: id, DSH_DESKTOP_UNSIGNED: '1' }
  if (channel === 'stable') {
    expect(() => createElectronBuilderConfig(local, 'darwin', 'arm64')).toThrow(/channel/u)
    const release = await import('../scripts/community-release.ts')
    const mock = vi.spyOn(release, 'communityRelease').mockReturnValue({
      assets: 'community', publisher: 'TEAMID1234', signingIdentity: 'Example', notices: [],
      update: { provider: 'generic', url: 'https://updates.example/release.json', updaterCacheDirName: scheme + '-updater' },
    })
    onTestFinished(() => { mock.mockRestore() })
    Object.assign(local, {
      DSH_DESKTOP_UNSIGNED: '0', DSH_COMMUNITY_CHANNEL: channel, DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234', APPLE_KEYCHAIN_PROFILE: 'fixture',
    })
  }
  const config = createElectronBuilderConfig(local, 'darwin', 'arm64')
  expect(config.publish).toBeNull()
  expect(config.extraMetadata.dshCommunityUpdates).toBe(channel === 'stable' ? true : undefined)
  expect(config).toMatchObject({ appId: id, productName, protocols: [{ name: productName, schemes: [scheme] }],
    extraMetadata: { name: scheme, dshDesktopAppId: id } })
  const packager = new Packager({ projectDir: tmpdir() })
  Object.defineProperties(packager, {
    config: { value: config },
    metadata: { value: { ...config.extraMetadata, version: '1.0.0' } },
  })
  const info = new AppInfo(packager, undefined)
  expect(info.updaterCacheDirName).toBe(`${scheme}-updater`)
  expect(communityInstallerDefines(id)).toContain(`!define DSH_COMMUNITY_CHANNEL "${channel}"`)
  expect(communityInstallerDefines(id)).toContain(`!define DSH_COMMAND_OWNER_KEY "Software\\DSHCommunity\\${channel}\\Command"`)
  expect(communityInstallerDefines(id)).toContain(`!define DSH_PROTOCOL_KEY "Software\\Classes\\${scheme}"`)
  expect(communityInstallerDefines('com.deepseek.harness')).toBe('')
})
