/** Archive and file fingerprints for optional Desktop executables. */
import { packageSources } from './sources.ts'
import minGit from './mingit.json' with { type: 'json' }
import type { Asset, Target } from './types.ts'
import type { ExecutablePin } from './store.ts'

/** Git for Windows v2.56.1.windows.2, release asset digest checked against the domestic copy. */
const windowsGit: Asset = {
  id: 'git', check: 'git', target: 'win32-x64', version: minGit.version,
  bytes: minGit.bytes, sha256: minGit.sha256,
  entry: 'ucrt64/bin/git.exe', requires: [], license: 'GPL-2.0-only',
  sources: [
    { url: 'https://mirrors.huaweicloud.com/git-for-windows/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip', redirects: [] },
    { url: 'https://registry.npmmirror.com/-/binary/git-for-windows/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip', redirects: ['cdn.npmmirror.com'] },
    { url: 'https://mirrors.tuna.tsinghua.edu.cn/github-release/git-for-windows/git/LatestRelease/MinGit-2.56.1.2-64-bit.zip', redirects: [] },
    { url: 'https://mirror.nju.edu.cn/github-release/git-for-windows/git/LatestRelease/MinGit-2.56.1.2-64-bit.zip', redirects: [] },
    { url: 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip',
      redirects: ['release-assets.githubusercontent.com'] },
  ],
}

/** Only HTTPS Git, its runtime libraries, certificate bundle and attribution. No shell, hooks or credential managers. */
export const gitFiles: Readonly<Record<Target, Readonly<Record<string, ExecutablePin>>>> = {
  'win32-x64': minGit.files,
  'darwin-arm64': {
    'bin/git': { bytes: 3558144, sha256: '0e9426b4023bb970969d731e8d2b14c39bdab366ef257834c86406ab13b1960a' },
    'bin/git-remote-https': { bytes: 2142608, sha256: '3d6a5fdbd95cac6717efedc9e5e8eb0ef815381099eb981cceab457a8d98c747' },
  },
}

const macGitUrl = 'https://github.com/desktop/dugite-native/releases/download/v2.56.1-1/dugite-native-v2.56.1-43cd244-macOS-arm64.tar.gz'

/** The macOS digest comes from dugite 3.3.4's embedded-git.json. Only the fixed release URL goes through the mirror. */
export const gitArchives: Readonly<Record<Target, Asset>> = {
  'win32-x64': windowsGit,
  'darwin-arm64': {
    id: 'git', check: 'git', target: 'darwin-arm64', version: '2.56.1', entry: 'bin/git',
    bytes: 63505301, sha256: '50d3cc0c2370304a137f52083912607b458fd05b2e1fed323379a8d264b5582a',
    requires: [], license: 'GPL-2.0-only',
    sources: [
      { url: 'https://gh-proxy.com/' + macGitUrl, redirects: [] },
      { url: macGitUrl, redirects: ['release-assets.githubusercontent.com'] },
    ],
  },
}

function probeAsset(target: Target, bytes: number, sha256: string): Asset {
  const version = '9.0.2'
  const path = '/@seankit/ffprobe-' + target + '/-/ffprobe-' + target + '-' + version + '.tgz'
  return {
    id: 'ffprobe', check: 'ffprobe', target, version, bytes, sha256,
    entry: target === 'win32-x64' ? 'package/bin/ffprobe.exe' : 'package/bin/ffprobe',
    requires: [], license: 'GPL-3.0-or-later',
    sources: packageSources('npm', path),
  }
}

/** Archive SHA-256 calculated after verifying the respective npm registry SHA-512 integrity. */
export const probeArchives: Readonly<Record<Target, Asset>> = {
  'darwin-arm64': probeAsset('darwin-arm64', 29615656, '6afb693336d068f26ec8d19f5a4423fefd806971c46558ac04aed2cd90cf1c8e'),
  'win32-x64': probeAsset('win32-x64', 39510576, '7934af08d4f063a11c53fa09242c66b84437afd9dbd79b75546428a2173ca21d'),
}

/** Uncompressed ffprobe binary fingerprints, independent of the tarball check. */
export const probeExecutables: Readonly<Record<Target, ExecutablePin>> = {
  'darwin-arm64': { bytes: 66158064, sha256: '2738aa46a7f9acbc8ab09a6715554c90f7de603171ac403726765685df6a0059' },
  'win32-x64': { bytes: 105221120, sha256: 'f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52' },
}

/**
 * Resolve a fixed installation path relative to a private tool directory.
 * @param asset - Verified catalog selection.
 * @returns A platform filename or the Git binary within its fixed distribution tree.
 */
export function executableName(asset: Asset): string {
  if (asset.id === 'git') return gitArchives[asset.target].entry
  return asset.id + (asset.target === 'win32-x64' ? '.exe' : '')
}

/**
 * Check the supported tool layout while allowing an authenticated catalog to update the source URLs.
 * @param asset - Selected archive from the Host inventory.
 * @returns Whether a built-in extractor can handle these exact bytes.
 */
export function matchesArchive(asset: Asset): boolean {
  const expected = (asset.id === 'git' ? gitArchives : probeArchives)[asset.target]
  return asset.id === expected.id && asset.check === expected.check && asset.entry === expected.entry
    && asset.version === expected.version && asset.bytes === expected.bytes && asset.sha256 === expected.sha256
    && asset.requires.length === 0
}
