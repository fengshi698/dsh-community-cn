/** Read installer contents without starting the application or running an installer. */
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readdir, rm, rmdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { promisify } from 'node:util'
import { verifyMacOSDiskImage, verifyMacOSNotarizedApplication, verifyMacOSSignature } from '../../apps/desktop/scripts/verify-macos-signature.mjs'
import type { CommunityIdentity } from '../../apps/desktop/src/community.ts'

const run = promisify(execFile)
const timeout = 180_000
const options = { timeout, env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR } }

/**
 * @param archive - Absolute application ASAR path.
 * @param path - Slash-separated entry within the archive. The ASAR reader uses host path separators.
 * @returns Bytes from the ASAR reader pinned by Desktop's builder.
 */
export function archiveFile(archive: string, path: string): Buffer {
  const desktop = createRequire(new URL('../../apps/desktop/package.json', import.meta.url))
  const builder = createRequire(desktop.resolve('app-builder-lib/package.json'))
  const asar = builder('@electron/asar') as { extractFile: (file: string, entry: string) => Buffer }
  return asar.extractFile(archive, normalize(path))
}

async function windowsFile(
  file: string, kind: 'installer' | 'application', identity: CommunityIdentity, version: string, publisher?: string,
): Promise<void> {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$file = $env:DSH_INSPECT_FILE',
    '$info = [Diagnostics.FileVersionInfo]::GetVersionInfo($file)',
    '$info | Select-Object ProductName, ProductVersion, FileVersion | ConvertTo-Json -Compress',
    'if ($env:DSH_CERT) {',
    '$s = Get-AuthenticodeSignature -LiteralPath $file',
    'if ($s.Status -ne "Valid" -or $s.SignatureType -ne "Authenticode" -or !$s.TimeStamperCertificate) { exit 2 }',
    '$digest = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($s.SignerCertificate.RawData)).Replace("-","")',
    'if ($digest -ne $env:DSH_CERT) { exit 3 }',
    '}',
  ].join('\n')
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout, windowsHide: true, env: {
      SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, DSH_INSPECT_FILE: file,
      DSH_CERT: publisher ?? '',
    },
  })
  const resource = JSON.parse(stdout) as Record<string, unknown>
  // NSIS keeps SemVer in ProductVersion. The app's resource editor restores SemVer in FileVersion only.
  const productVersion = kind === 'installer' ? version : version.replace(/-.*$/u, '') + '.0'
  if (resource.ProductName !== identity.productName || resource.ProductVersion !== productVersion
    || (kind === 'application' && resource.FileVersion !== version)) throw new Error('Unexpected Windows ' + kind + ' metadata')
}

/**
 * @param file - Local installer or archive.
 * @param format - Validated file format.
 * @param identity - Expected channel identity.
 * @param version - Expected application version.
 * @returns Private inspection directory and asynchronous cleanup. Failed detach leaves the mount untouched.
 */
export async function openInstaller(file: string, format: string, identity: CommunityIdentity, version: string) {
  if (format === 'exe') await windowsFile(file, 'installer', identity, version)
  const root = await mkdtemp(join(tmpdir(), 'community-inspect-'))
  let mounted = false
  const clean = async () => {
    if (format === 'dmg') {
      if (mounted) await run('/usr/bin/hdiutil', ['detach', root], options)
      await rmdir(root)
    } else {
      await rm(root, { recursive: true, force: true })
    }
  }
  try {
    let payload = root
    if (format === 'dmg') {
      await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', root, file], options)
      mounted = true
    } else if (format === 'zip') {
      await run('/usr/bin/ditto', ['-x', '-k', file, root], options)
      const entries = (await readdir(root)).filter(entry => entry !== '__MACOSX')
      if (entries.length !== 1 || entries[0] !== identity.productName + '.app') throw new Error('Unexpected ZIP application')
    } else {
      const tool = join(process.env.ProgramFiles ?? 'C:\\Program Files', '7-Zip/7z.exe')
      await run(tool, ['e', '-tnsis', '-y', '-o' + root, file, '-r', 'app-64.7z'], options)
      payload = join(root, 'payload')
      await run(tool, ['x', '-y', '-o' + payload, join(root, 'app-64.7z')], options)
    }
    const bundle = join(root, identity.productName + '.app')
    if (format !== 'exe') {
      if (!(await lstat(bundle)).isDirectory()) throw new Error('Missing application')
      payload = join(bundle, 'Contents')
    }
    const executable = format === 'exe' ? join(payload, identity.productName + '.exe') : join(payload, 'MacOS', identity.productName)
    const resources = join(payload, format === 'exe' ? 'resources' : 'Resources')
    return { resources, executable, bundle, [Symbol.asyncDispose]: clean }
  } catch (error) {
    await clean()
    throw error
  }
}

/**
 * @param file - Local release file.
 * @param format - Installer or archive format.
 * @param payload - Extracted or mounted application.
 * @param identity - Expected channel identity.
 * @param version - Expected product version.
 * @param signed - An approved publisher requires native verification. Local previews check product metadata only.
 * @returns Resolves after all required native checks succeed.
 */
export async function verifyApplication(
  file: string, format: string, payload: Awaited<ReturnType<typeof openInstaller>>, identity: CommunityIdentity, version: string,
  signed?: { publisher: string; signingIdentity: string | undefined; companion?: string | undefined },
): Promise<void> {
  if (format === 'exe') {
    if (signed) await windowsFile(file, 'installer', identity, version, signed.publisher)
    return windowsFile(payload.executable, 'application', identity, version, signed?.publisher)
  }
  const { bundle } = payload
  const { stdout } = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(bundle, 'Contents/Info.plist')], options)
  const plist = JSON.parse(stdout) as Record<string, unknown>
  const urls = plist.CFBundleURLTypes as { CFBundleURLSchemes: unknown }[]
  if (plist.CFBundleIdentifier !== identity.appId || plist.CFBundleShortVersionString !== version
    || plist.CFBundleDisplayName !== identity.productName || plist.CFBundleExecutable !== identity.productName
    || !Array.isArray(urls) || urls.length !== 1 || JSON.stringify(urls[0]?.CFBundleURLSchemes) !== JSON.stringify([identity.scheme])) {
    throw new Error('Invalid macOS application identity')
  }
  if (!signed) return
  if (!signed.signingIdentity) throw new Error('Missing Developer ID')
  const { stderr } = await run('/usr/bin/codesign', ['--display', '--verbose=4', bundle], options)
  if (!stderr.split(/\r?\n/u).includes('Identifier=' + identity.appId)) throw new Error('Unexpected signed application ID')
  const expected = { signingIdentity: signed.signingIdentity, teamId: signed.publisher }
  if (!signed.companion) throw new Error('Missing signed Computer Use application')
  verifyMacOSNotarizedApplication(signed.companion, expected)
  if (format === 'zip') {
    verifyMacOSNotarizedApplication(bundle, expected)
    return
  }
  verifyMacOSDiskImage(file, expected)
  verifyMacOSSignature(bundle, expected)
  await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle], options)
}
