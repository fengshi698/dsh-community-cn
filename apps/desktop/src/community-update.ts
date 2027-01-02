/** Community release policy. No updater trust comes from user settings or the remote feed. */
import { execFile } from 'node:child_process'
import { createHash, verify, type KeyObject } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { gt, prerelease, valid } from 'semver'
import type { CommunityIdentity } from './community.ts'

/** Artifact claims covered by the community Ed25519 signature. */
export interface Release {
  appId: string
  channel: string
  version: string
  target: string
  bytes: number
  sha256: string
  url: string
}

/** Reviewed per-build trust. The publisher is a Developer ID team or an Authenticode certificate SHA-256. */
export interface CommunitySource {
  readonly feed: string
  /** Optional fallback HTTPS feed URLs tried in order when the primary feed is unavailable. */
  readonly fallbackFeeds?: readonly string[]
  /** Optional additional approved HTTPS origins allowed for signed artifacts and CDN redirects. */
  readonly allowedOrigins?: readonly string[]
  readonly keyId: string
  readonly publicKey: KeyObject
  readonly publisher?: string | undefined
  readonly page?: string
}

/** Release sources indexed by application ID and native target. No public channel is enabled. */
export const communitySources: ReadonlyMap<string, CommunitySource> = new Map()

/** Community update policy failure reported through its existing status message. */
export class CommunityUpdateError extends HarnessError {}

const run = promisify(execFile)
const maxBytes = 16 * 1024
const hexHash = /^[a-f0-9]{64}$/u

function secureURL(value: string): URL | undefined {
  const url = URL.parse(value)
  if (url && url.href === value && url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search) return url
}

function secureOrigin(value: string): string | undefined {
  const parsed = URL.parse(value)
  if (parsed && parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash && !parsed.search) {
    return parsed.origin
  }
}

function collectApprovedOrigins(feed: string, allowedOrigins?: readonly string[]): Set<string> {
  const origins = new Set<string>()
  const primary = secureURL(feed)?.origin
  if (primary) origins.add(primary)
  for (const extra of allowedOrigins ?? []) {
    const origin = secureOrigin(extra)
    if (origin) origins.add(origin)
  }
  return origins
}

/**
 * @param url - Artifact URL to issue or accept.
 * @param target - Native platform and architecture.
 * @param feed - Build-owned metadata URL.
 * @param allowedOrigins - Optional additional approved HTTPS CDN origins.
 * @returns Whether the URL has an eligible filename and shares an approved HTTPS origin.
 */
export function communityArtifactURL(
  url: string,
  target: string,
  feed: string,
  allowedOrigins?: readonly string[],
): boolean {
  const artifact = secureURL(url)
  const approved = collectApprovedOrigins(feed, allowedOrigins)
  return !!artifact && approved.has(artifact.origin)
    && /\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:zip|exe)$/u.test(artifact.pathname)
    && artifact.pathname.endsWith(target === 'darwin-arm64' ? '.zip' : '.exe')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface SignedRelease {
  release: Release
  sha512: string
  expiresAt: number
}

function authenticate(input: unknown, source: CommunitySource): SignedRelease | undefined {
  if (!record(input) || input.keyId !== source.keyId || typeof input.payload !== 'string' || input.payload.length > maxBytes
    || typeof input.signature !== 'string' || input.signature.length !== 88) return
  const bytes = Buffer.from(input.payload, 'base64')
  const signature = Buffer.from(input.signature, 'base64')
  if (bytes.toString('base64') !== input.payload || signature.toString('base64') !== input.signature
    || !verify(null, bytes, source.publicKey, signature)) return
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return
  }
  if (!record(data) || data.format !== 'dsh-community-release-v1' || typeof data.expiresAt !== 'number'
    || !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now()
    || typeof data.sha512 !== 'string' || !/^[a-zA-Z0-9+/]{86}==$/u.test(data.sha512) || !record(data.release)) return
  const { appId, channel, target, version, bytes: size, sha256, url } = data.release
  if (typeof appId !== 'string' || typeof channel !== 'string' || typeof target !== 'string'
    || typeof version !== 'string' || valid(version) !== version || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0
    || typeof sha256 !== 'string' || !hexHash.test(sha256) || typeof url !== 'string') return
  if (!communityArtifactURL(url, target, source.feed, source.allowedOrigins)) return
  return { expiresAt: data.expiresAt, sha512: data.sha512, release: { appId, channel, target, version, bytes: size, sha256, url } }
}

async function readFeed(feed: string, allowedOrigins?: ReadonlySet<string>): Promise<unknown> {
  const hasExtraOrigins = Boolean(allowedOrigins && allowedOrigins.size > 1)
  let current = feed
  let response: Response | undefined
  for (let hop = 0; hop <= (hasExtraOrigins ? 3 : 0); hop++) {
    response = await fetch(current, {
      redirect: hasExtraOrigins ? 'manual' : 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(15_000),
    })
    if (hasExtraOrigins && response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      const next = location ? URL.parse(location, current) : null
      if (!next || next.protocol !== 'https:' || next.username || next.password || !allowedOrigins?.has(next.origin)) {
        throw new CommunityUpdateError('Community feed redirect rejected', 'DESKTOP_COMMUNITY_FEED_UNAVAILABLE')
      }
      current = next.href
      continue
    }
    break
  }
  if (!response || response.status !== 200 || !response.body) {
    throw new CommunityUpdateError('Community feed unavailable', 'DESKTOP_COMMUNITY_FEED_UNAVAILABLE')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > maxBytes) throw new CommunityUpdateError('Community feed too large', 'DESKTOP_COMMUNITY_FEED_TOO_LARGE')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** One immutable distribution channel for the running application. */
export class CommunityUpdates {
  private accepted: SignedRelease | undefined

  readonly identity: CommunityIdentity
  readonly target: string
  private readonly source: CommunitySource | null | undefined

  constructor(identity: CommunityIdentity, target: string, source: CommunitySource | null | undefined = communitySources.get(identity.appId + '/' + target)) {
    this.identity = identity
    this.target = target
    this.source = source
  }

  /** The sole fallback destination when this build lacks a complete trust configuration. */
  get manualPage(): string | undefined {
    return this.source?.page && secureURL(this.source.page)?.href
  }

  /** Approved HTTPS origins for signed artifacts and multi-CDN redirects when multi-origin distribution is configured. */
  get approvedRedirectOrigins(): ReadonlySet<string> | undefined {
    if (!this.source?.allowedOrigins?.length) return undefined
    return collectApprovedOrigins(this.source.feed, this.source.allowedOrigins)
  }

  /** Only reviewed HTTPS feeds with both kinds of verification support automatic checks. */
  get enabled(): boolean {
    const publisher = this.source?.publisher
    if (!publisher || !secureURL(this.source.feed) || !this.source.keyId
      || this.source.publicKey.type !== 'public' || this.source.publicKey.asymmetricKeyType !== 'ed25519') return false
    if ((this.source.fallbackFeeds ?? []).some(candidate => !secureURL(candidate))) return false
    if ((this.source.allowedOrigins ?? []).some(origin => !secureOrigin(origin))) return false
    if (this.target === 'darwin-arm64') return /^[A-Z0-9]{10}$/u.test(publisher)
    return this.target === 'win32-x64' && hexHash.test(publisher)
  }

  /**
   * @param input - Untrusted release envelope.
   * @param installed - Running application version.
   * @param target - Local native platform and architecture.
   * @returns Whether the authenticated artifact needs platform verification or only manual download is possible.
   */
  updateDecision(input: unknown, installed: string, target: string): 'skip' | 'manual' | 'verify-platform' {
    this.accepted = undefined
    if (!this.enabled || !this.source) return this.manualPage ? 'manual' : 'skip'
    const signed = authenticate(input, this.source)
    if (!signed) return 'skip'
    const { appId, channel, target: native, version } = signed.release
    if (target !== this.target || native !== target || this.identity.appId !== appId || this.identity.channel !== channel
      || !valid(installed) || !gt(version, installed) || (channel === 'stable' && prerelease(version))) return 'skip'
    this.accepted = signed
    return 'verify-platform'
  }

  /**
   * @param installed - Actual shell version.
   * @returns Authenticated release metadata or no newer compatible release.
   */
  async latest(installed: string): Promise<SignedRelease | undefined> {
    this.accepted = undefined
    if (!this.enabled || !this.source) return
    const feeds = [this.source.feed, ...(this.source.fallbackFeeds ?? [])]
    const approved = this.approvedRedirectOrigins
    let lastError: unknown
    for (const feedUrl of feeds) {
      try {
        const envelope = await readFeed(feedUrl, approved)
        this.updateDecision(envelope, installed, this.target)
        return this.accepted
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new CommunityUpdateError('Community feed unavailable', 'DESKTOP_COMMUNITY_FEED_UNAVAILABLE')
  }

  /** Revoke authority immediately on cancellation or rejection. */
  revoke(): void { this.accepted = undefined }

  /** Current authenticated candidate, invalidated when the signed metadata expires. */
  get candidate(): Release | undefined {
    if (this.accepted && this.accepted.expiresAt > Date.now()) return this.accepted.release
  }

  /**
   * @param release - Release selected by the active check.
   * @param file - Actual pending file returned by the platform updater.
   * @returns True only for a current, intact package with verified platform ownership.
   */
  async canInstall(release: Release, file: string): Promise<boolean> {
    if (release !== this.candidate) return false
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size !== release.bytes) return false
      const digest = createHash('sha256')
      for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) digest.update(chunk)
      if (digest.digest('hex') !== release.sha256 || !await this.verifyPublisher(file)) return false
      const current = await lstat(file)
      return release === this.candidate && current.isFile() && current.ino === stat.ino && current.dev === stat.dev
        && current.ctimeMs === stat.ctimeMs && current.size === stat.size
    } catch {
      return false
    }
  }

  /**
   * Check the platform trust chain and the build's pinned publisher.
   * @param file - Hash-verified installer or ZIP.
   * @returns Whether the platform accepted the expected publisher.
   */
  async verifyPublisher(file: string): Promise<boolean> {
    if (!this.enabled || !this.source?.publisher || this.target !== process.platform + '-' + process.arch) return false
    const timeout = 120_000
    if (process.platform === 'win32') {
      const script = [
        '$ErrorActionPreference = "Stop"',
        '$s = Get-AuthenticodeSignature -LiteralPath $env:DSH_UPDATE_FILE',
        'if ($s.Status -ne "Valid" -or $s.SignatureType -ne "Authenticode") { exit 1 }',
        '[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($s.SignerCertificate.RawData)).Replace("-","")',
      ].join('\n')
      const command = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const { stdout } = await run(command, ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout, windowsHide: true, env: { ...process.env, DSH_UPDATE_FILE: file } })
      return stdout.trim().toLowerCase() === this.source.publisher
    }
    const directory = await mkdtemp(join(tmpdir(), 'dsh-update-'))
    try {
      await run('/usr/bin/ditto', ['-x', '-k', file, directory], { timeout })
      const entries = (await readdir(directory)).filter(name => name !== '__MACOSX')
      const bundle = join(directory, this.identity.productName + '.app')
      if (entries.length !== 1 || !(await lstat(bundle)).isDirectory()) return false
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { timeout })
      const { stderr } = await run('/usr/bin/codesign', ['--display', '--verbose=4', bundle], { timeout })
      const fields = stderr.split(/\r?\n/u)
      if (!fields.includes('Identifier=' + this.identity.appId) || !fields.includes('TeamIdentifier=' + this.source.publisher)
        || !fields.some(line => line.startsWith('Authority=Developer ID Application: '))) return false
      const { stdout } = await run('/usr/bin/plutil', [
        '-extract', 'CFBundleShortVersionString', 'raw', join(bundle, 'Contents', 'Info.plist'),
      ], { timeout })
      if (stdout.trim() !== this.candidate?.version) return false
      await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle], { timeout })
      return true
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
}
