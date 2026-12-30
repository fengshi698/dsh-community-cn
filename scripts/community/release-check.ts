/** Check a final community installer or update archive, independently of packaging logs. */
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { load } from 'js-yaml'
import { readPrimaryRuntime, workspaceDependencyPaths } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { communityChannels } from '../../apps/desktop/src/community.ts'
import { communityRelease } from '../../apps/desktop/scripts/community-release.ts'
import { validateDesktopBuildVersion } from '../../apps/desktop/scripts/desktop-build-version.mjs'
import { matchingArchitecture } from '../../apps/desktop/scripts/native-package-builds.mjs'
import { sharedTextureAddonNames } from '../../apps/desktop/scripts/verify-shared-texture.mjs'
import { readCuaApplication } from '../cua-helper/payload.ts'
import { primaryRuntimePayloadDigest } from '../primary-runtime/prepare.ts'
import lock from '../primary-runtime/lock.json' with { type: 'json' }
import { archiveFile, openInstaller, verifyApplication } from './release-native.ts'

/** Only verified files are eligible for their own channel. Test files lack release authorization. */
export interface InspectedRelease {
  readonly appId: string
  readonly target: string
  readonly version: string
  readonly bytes: number
  readonly sha256: string
  readonly trust: 'verified' | 'test' | 'blocked'
  readonly reason?: string
}

async function checkRuntime(
  resources: string, executable: string, windows: boolean, version: string, signed: boolean,
): Promise<string | undefined> {
  const platform = windows ? 'win32' : 'darwin'
  const arch = windows ? 'x64' : 'arm64'
  const target = platform + '-' + arch
  const root = join(resources, 'runtime/primary-runtime')
  const runtime = await readPrimaryRuntime(root)
  const entries = workspaceDependencyPaths(root, runtime)
  const archive = join(resources, 'app.asar')
  const desktop = JSON.parse(archiveFile(archive, 'dsh/desktop-runtime.json').toString()) as {
    platform: unknown
    arch: unknown
    release: { version: unknown; nodeVersion: unknown; pnpmVersion: unknown }
  }
  if (runtime.platform !== platform || runtime.arch !== arch || runtime.python !== lock.pythonVersion || runtime.node !== lock.nodeVersion
    || runtime.payloadDigest !== primaryRuntimePayloadDigest(windows ? 'win-x64' : 'mac-arm64', lock, runtime.pnpm)
    || !isDeepStrictEqual(runtime.pythonPackages, lock.pythonPackages) || !entries.node || !entries.pnpm
    || desktop.platform !== platform || desktop.arch !== arch || desktop.release.version !== runtime.desktopVersion
    || desktop.release.nodeVersion !== runtime.node || desktop.release.pnpmVersion !== runtime.pnpm
    || validateDesktopBuildVersion(version, runtime.desktopVersion) !== version) throw new Error('Unexpected runtime')
  if (!(await lstat(entries.pnpm)).isFile() || !archiveFile(archive, 'dsh/node_modules/@deepseek-ai/dsh-tool-cn-mirror/lib/index.js').length) {
    throw new Error('Missing runtime component')
  }
  const unpacked = archive + '.unpacked'
  const helpers = join(unpacked, 'dsh/node_modules/@deepseek-ai')
  const companions: string[] = []
  let companion: string | undefined
  if (windows) {
    const bin = join(helpers, 'dsh-cua-windows/native/bin/win-x64')
    companions.push(join(bin, 'dsh-cua-windows.exe'), join(bin, 'dsh-app-cast-helper.exe'))
  } else if (signed) {
    companion = readCuaApplication(join(helpers, 'dsh-cua-macos/native/bin', target)).application
    companions.push(join(companion, 'Contents/MacOS/dsh-cua-native'), join(companion, 'Contents/Helpers/dsh-app-cast-helper'))
  }
  const python = windows ? entries.python : join(root, 'dependencies/python/bin/python' + runtime.python.split('.').slice(0, 2).join('.'))
  for (const path of [
    executable, entries.node, python,
    ...sharedTextureAddonNames(platform).map(name => join(unpacked, 'lib/native', target, name + '.node')),
    join(helpers, 'dsh-cua-animations/native/bin', target, windows ? 'dsh-cua-animator.exe' : 'dsh-cua-animator'),
    ...companions,
  ]) {
    if (!(await lstat(path)).isFile()) throw new Error('Missing native payload')
    await using handle = await open(path)
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536))
    if (!matchingArchitecture(buffer.subarray(0, bytesRead), { platform, arch })) throw new Error('Unexpected binary architecture')
  }
  return companion
}

async function inspectContents(path: string) {
  const name = basename(path)
  const identity = name.startsWith(communityChannels.preview.scheme + '-') ? communityChannels.preview : communityChannels.stable
  if (!name.startsWith(identity.scheme + '-')) throw new Error('Unknown product')
  const match = /^(.+)-(mac-arm64|win-x64)(-unsigned)?\.(dmg|zip|exe)$/u.exec(name.slice(identity.scheme.length + 1))
  if (!match) throw new Error('Unknown artifact name')
  const [, version, platform, suffix, format] = match
  if (!version || !format) throw new Error('Missing artifact fields')
  const windows = platform === 'win-x64'
  const target = windows ? 'win32-x64' : 'darwin-arm64'
  if (windows !== (format === 'exe') || target !== process.platform + '-' + process.arch) throw new Error('Wrong inspection host or format')
  await using payload = await openInstaller(path, format, identity, version)
  const { resources } = payload
  const manifest = JSON.parse(archiveFile(join(resources, 'app.asar'), 'package.json').toString()) as Record<string, unknown>
  if (manifest.dshDesktopAppId !== identity.appId || manifest.name !== identity.scheme || manifest.version !== version
    || 'dshMandatoryUpdatePolicy' in manifest || 'dshDesktopUpdateChannel' in manifest) throw new Error('Wrong product or version')
  const result = { appId: identity.appId, version, target }
  const companion = await checkRuntime(resources, payload.executable, windows, version, manifest.dshCommunityUpdates === true)
  if (identity.channel === 'preview' && !('dshCommunityUpdates' in manifest) && format !== 'zip') {
    await verifyApplication(path, format, payload, identity, version)
    return { ...result, trust: 'test' as const }
  }
  if (suffix || manifest.dshCommunityUpdates !== true || manifest.dshBuildDirty !== false
    || typeof manifest.dshBuildCommit !== 'string' || !/^[a-f0-9]{40}$/u.test(manifest.dshBuildCommit)) throw new Error('Unqualified build')
  const release = communityRelease(identity, target, version)
  for (const { from, to } of release.notices) {
    if (!(await readFile(join(resources, to))).equals(await readFile(from))) throw new Error('Missing or changed notice')
  }
  if (!(await readFile(join(resources, 'icon.png'))).equals(await readFile(join(release.assets, 'icon-windows.png')))
    || (windows && !(await readFile(join(resources, 'tray.ico'))).equals(await readFile(join(release.assets, 'tray-windows.ico'))))) {
    throw new Error('Unexpected community artwork')
  }
  if (!isDeepStrictEqual(load(await readFile(join(resources, 'app-update.yml'), 'utf8')), release.update)) throw new Error('Incorrect updater configuration')
  await verifyApplication(path, format, payload, identity, version, { ...release, companion })
  return { ...result, trust: 'verified' as const }
}

async function digestFile(file: string | FileHandle) {
  const digest = createHash('sha256')
  let bytes = 0
  const stream = typeof file === 'string' ? createReadStream(file) : file.createReadStream({ autoClose: false, start: 0 })
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    digest.update(chunk)
    bytes += chunk.length
  }
  return { sha256: digest.digest('hex'), bytes }
}

function sameFile(left: BigIntStats, right: BigIntStats) {
  return right.isFile() && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.mode === right.mode && left.uid === right.uid && left.gid === right.gid
}

function sameSource(before: BigIntStats, after: BigIntStats) {
  return sameFile(before, after) && before.ctimeNs === after.ctimeNs
}

async function inspectSnapshot(copy: string, source: FileHandle, path: string, original: BigIntStats): Promise<InspectedRelease> {
  const before = await lstat(copy, { bigint: true })
  const { sha256, bytes } = await digestFile(copy)
  try {
    if (!sameSource(original, await source.stat({ bigint: true })) || BigInt(bytes) !== original.size) {
      throw new Error('Artifact changed while copying')
    }
    const result = await inspectContents(copy)
    const after = await lstat(copy, { bigint: true })
    if (!sameFile(before, after) || BigInt(bytes) !== before.size) throw new Error('Snapshot changed during inspection')
    if (before.ctimeNs !== after.ctimeNs) {
      // Only the private DMG can acquire a checksum attribute during its first read-only mount.
      if (process.platform !== 'darwin' || !copy.endsWith('.dmg')) throw new Error('Snapshot changed during inspection')
      const second = await digestFile(copy)
      if (!sameSource(after, await lstat(copy, { bigint: true })) || second.sha256 !== sha256 || second.bytes !== bytes) {
        throw new Error('DMG changed during inspection')
      }
    }
    const final = await digestFile(source)
    if (final.sha256 !== sha256 || final.bytes !== bytes || !sameSource(original, await lstat(path, { bigint: true }))) {
      throw new Error('Artifact changed during inspection')
    }
    return { ...result, bytes, sha256 }
  } catch (error) {
    return { appId: '', target: 'unknown', version: '', bytes, sha256, trust: 'blocked', reason: error instanceof Error ? error.message : 'Inspection failed' }
  }
}

/**
 * @param file - Regular local DMG, ZIP or NSIS file on its native host.
 * @returns Size and SHA-256 of the privately inspected copy. Identity requires a matching, unchanged source.
 * Unreadable inputs and copy or cleanup failures reject.
 */
export async function inspectRelease(file: string): Promise<InspectedRelease> {
  const path = resolve(file)
  const original = await lstat(path, { bigint: true })
  if (!original.isFile()) throw new Error('Expected a regular installer file')
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  await using source = await open(path, flags)
  if (!sameSource(original, await source.stat({ bigint: true }))) throw new Error('Artifact changed before inspection')
  const directory = await mkdtemp(join(tmpdir(), 'community-snapshot-'))
  try {
    const copy = join(directory, basename(path))
    await pipeline(source.createReadStream({ autoClose: false }), createWriteStream(copy, { flags: 'wx', mode: 0o600 }))
    return await inspectSnapshot(copy, source, path, original)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3 || !process.argv[2]) throw new Error('Expected a single installer path')
  const result = await inspectRelease(process.argv[2])
  console.log(JSON.stringify(result))
  if (result.trust !== 'verified') process.exitCode = 1
}
