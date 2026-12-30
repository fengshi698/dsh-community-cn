/** Community packaging uses the preview identity and drops the upstream update sources. */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { desktopArtifactBasename, desktopTargetBuildPaths, unpackedDesktopPaths } from '../scripts/desktop-build-paths.mjs'
import { communityBuildEnv, validateDesktopPackageEnvironment } from '../scripts/desktop-package-environment.mjs'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'
import { parseDesktopPackageInvocation } from '../scripts/package-target.ts'

const targets = [
  ['win-x64', 'win32', 'x64'],
  ['mac-arm64', 'darwin', 'arm64'],
] as const

const parent = {
  PATH: '/build/tools',
  DSH_DESKTOP_APP_ID: 'com.deepseek.harness',
  DSH_DESKTOP_TARGET_PLATFORM: 'linux',
  DSH_DESKTOP_TARGET_ARCH: 'arm64',
  DSH_DESKTOP_BUILD_VERSION: '0.0.0',
  DSH_DESKTOP_AUTO_UPDATE_ENV: 'test',
  DSH_DESKTOP_UPDATE_CHANNEL: 'nightly',
  DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: '{"allowedAuthOrigins":[]}',
  DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.test',
  DOWNLOAD_TEST_ORIGIN: 'https://release.example.test',
  DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
  download_test_cos_secret_key: 'fixture',
  DSH_PACKAGING_PRESET: 'production',
  DSH_PACKAGING_CONFIG_DIR: '/fixture/release',
  DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'fixture',
  APPLE_API_KEY: 'fixture',
  WIN_CSC_LINK: 'fixture',
  GH_TOKEN: 'fixture',
  GITHUB_RELEASE_TOKEN: 'fixture-github-release-token',
  GITLAB_TOKEN: 'fixture-gitlab-token',
  NODE_AUTH_TOKEN: 'fixture',
}

describe('local community packaging', () => {
  it.each(targets)('creates an offline %s configuration from a release environment', (name, platform, arch) => {
    const invocation = parseDesktopPackageInvocation([name, '--unsigned', '--community'], platform, arch)
    expect(invocation.community).toBe(name)
    const selected = communityBuildEnv(parent, name)
    expect(selected).toMatchObject({ DSH_DESKTOP_TARGET_PLATFORM: platform, DSH_DESKTOP_TARGET_ARCH: arch })
    validateDesktopPackageEnvironment(selected, invocation.target, invocation)
    const config = createElectronBuilderConfig(selected, 'linux', 'x64')
    expect(config).toMatchObject({
      appId: 'org.dshcommunity.desktop.preview',
      productName: 'DSH Community Preview',
      protocols: [{ name: 'DSH Community Preview', schemes: ['dsh-community-preview'] }],
      publish: null,
      extraMetadata: { dshDesktopAppId: 'org.dshcommunity.desktop.preview', name: 'dsh-community-preview' },
    })
    expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
    expect(config.extraMetadata).not.toHaveProperty('dshDesktopUpdateChannel')
    const retained = new Set(['PATH', 'DSH_DESKTOP_APP_ID', 'DSH_DESKTOP_TARGET_PLATFORM', 'DSH_DESKTOP_TARGET_ARCH'])
    expect(Object.keys(selected).filter(name => Object.hasOwn(parent, name) && !retained.has(name))).toEqual([])
    expect(selected.PATH).toBe(parent.PATH)
  })

  it.each(targets)('resolves the same %s file and resource names across packaging and smoke checks', (target, platform, arch) => {
    const environment = communityBuildEnv({}, target)
    const config = createElectronBuilderConfig({ ...environment, DSH_DESKTOP_UPDATE_CHANNEL: 'stale' }, platform, arch)
    const official = desktopTargetBuildPaths(target, {})
    const preview = desktopTargetBuildPaths(target, environment)
    expect(preview.root).not.toBe(official.root)
    expect(config.directories.output).toBe(preview.unsignedArtifacts)
    expect(config.artifactName).toBe('dsh-community-preview-${version}-${os}-${arch}-unsigned.${ext}')
    const os = platform === 'darwin' ? 'mac' : 'win'
    expect(desktopArtifactBasename(environment, '0.4.0-rc.1', os, arch, '-unsigned'))
      .toBe(`dsh-community-preview-0.4.0-rc.1-${os}-${arch}-unsigned`)
    expect(config.extraResources).toContainEqual({ from: preview.runtime, to: 'runtime' })
    expect(unpackedDesktopPaths('out', target, environment).executable).toBe(platform === 'darwin'
      ? join('out', 'mac-arm64', 'DSH Community Preview.app', 'Contents', 'MacOS', 'DSH Community Preview')
      : join('out', 'win-unpacked', 'DSH Community Preview.exe'))
    expect(config.nsis.differentialPackage).toBe(false)
    expect(config.nsis.installerSidebar).toBe(join(preview.root, 'installer-ui', 'uninstaller-sidebar.bmp'))
    expect(config.nsis).toMatchObject({ perMachine: false, allowElevation: false })
  })

  it('limits --community to the local unsigned preview targets', () => {
    expect(() => parseDesktopPackageInvocation(['mac-arm64', '--community'], 'darwin', 'arm64')).toThrow(/requires --unsigned/u)
    expect(() => parseDesktopPackageInvocation(['win-arm64', '--unsigned', '--community'], 'win32', 'x64')).toThrow(/win-x64 or mac-arm64/u)
    expect(parseDesktopPackageInvocation(['mac-arm64', '--unsigned'], 'darwin', 'arm64').community).toBeUndefined()
  })
})
