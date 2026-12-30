/** Offline selection of platform-specific managed tool catalogs. */

import { randomUUID, verify } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import { URL } from 'node:url'
import { HarnessError } from '@deepseek-ai/dsh-error'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { builtinCatalogs, catalogFeeds, catalogPublicKeys } from './builtin.ts'
import type { Catalog, Envelope, Target } from './types.ts'

/** Closed list accepted by the catalog, storage, and tool call parser. */
export const toolId = z.enum(['ffmpeg', 'ffprobe', 'git'])
/** Desktop runtime combinations supported by the bundled catalog. */
export const targetId = z.enum(['win32-x64', 'darwin-arm64'])
const hostName = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
const pathSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length
}

const sourceSchema = z.strictObject({
  url: z.string().refine((value) => {
    const url = URL.parse(value)
    return url !== null && url.protocol === 'https:' && url.href === value
      && !url.username && !url.password && !value.includes('#') && hostName.safeParse(url.hostname).success
  }),
  redirects: z.array(hostName).refine(unique),
})

const assetSchema = z.strictObject({
  id: toolId,
  target: targetId,
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u),
  bytes: z.int().positive(),
  sha256,
  sources: z.array(sourceSchema).min(1).refine(sources => unique(sources.map(source => source.url))),
  entry: z.string().refine(entry => entry.split('/').every(segment => pathSegment.test(segment) && !segment.endsWith('.'))),
  requires: z.array(toolId).refine(unique),
  license: z.string().refine(value => value.trim().length > 0),
  check: toolId,
}).refine(asset => asset.id === asset.check && !asset.requires.includes(asset.id))

const catalogSchema = z.strictObject({
  revision: z.int().positive(),
  assets: z.array(assetSchema).min(1).refine(assets => unique(assets.map(asset => asset.id))),
})

const envelopeSchema = z.strictObject({
  keyId: z.string(),
  payload: z.string(),
  signature: z.string(),
})

// Size of the encoded payload for this catalog format, before decoding untrusted input.
const maxEncodedPayload = 128 * 1024

function decodeBase64(value: string, maxLength: number): Buffer | undefined {
  if (value.length === 0 || value.length > maxLength) return undefined
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : undefined
}

function signedJson(input: unknown): unknown {
  if (catalogPublicKeys.size === 0) return undefined
  const envelope = envelopeSchema.safeParse(input)
  if (!envelope.success) return undefined
  const key = catalogPublicKeys.get(envelope.data.keyId)
  if (key?.asymmetricKeyType !== 'ed25519' || key.type !== 'public') return undefined
  const payload = decodeBase64(envelope.data.payload, maxEncodedPayload)
  const signature = decodeBase64(envelope.data.signature, 88)
  if (!payload || signature?.length !== 64 || !verify(null, payload, key, signature)) return undefined

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload))
  } catch {
    return undefined
  }
}

function authenticatedCatalog(target: Target, input: unknown): Catalog | undefined {
  const parsed = catalogSchema.safeParse(signedJson(input))
  if (!parsed.success || parsed.data.assets.some(asset => asset.target !== target)) return undefined
  return parsed.data
}

/**
 * Select the highest authenticated revision for the target. A saved catalog wins ties
 * with incoming updates. The built-in revision is the minimum and wins ties with saved data.
 * @param target - Platform and architecture of the local execution host.
 * @param saved - Previously accepted signed catalog, revalidated on every read.
 * @param incoming - Optional signed update, supplied by the caller.
 * @returns Selected catalog, with data owned by the caller.
 */
export function selectCatalog(target: Target, saved: Envelope | undefined, incoming: Envelope | undefined): Catalog {
  const builtin = builtinCatalogs[target]
  const cached = authenticatedCatalog(target, saved)
  const update = authenticatedCatalog(target, incoming)
  const baseline = cached && cached.revision > builtin.revision ? cached : builtin
  if (update && update.revision > baseline.revision) return update
  return baseline === builtin ? structuredClone(builtin) : baseline
}

const maxEnvelopeBytes = maxEncodedPayload + 1024

function catalogFile(home: string, target: Target): string {
  return join(home, 'catalog-' + target + '.json')
}

// New executable hashes need matching independent pins in the Host's tool store.
function supportedCatalog(target: Target, envelope: unknown): Catalog | undefined {
  const catalog = authenticatedCatalog(target, envelope)
  if (!catalog) return
  const trusted = builtinCatalogs[target].assets
  if (catalog.assets.length !== trusted.length || catalog.assets.some(asset => !trusted.some(pin =>
    asset.id === pin.id && asset.sha256 === pin.sha256 && asset.bytes === pin.bytes
    && asset.entry === pin.entry && asset.version === pin.version && asset.requires.length === 0))) return
  return catalog
}

function readSavedCatalog(home: string, target: Target): Catalog | undefined {
  const path = catalogFile(home, target)
  const stat = lstatSync(path)
  if (stat.isFile() && stat.size <= maxEnvelopeBytes) return supportedCatalog(target, JSON.parse(readFileSync(path, 'utf8')))
}

/**
 * Load the verified snapshot shared by execution, permission prompts and diagnostics.
 * @param home - Desktop Host profile directory for this channel.
 * @param target - Local native target.
 * @returns Highest compatible persisted revision, falling back to the packaged pins.
 */
export function activeCatalog(home: string, target: Target): Catalog {
  const fallback = builtinCatalogs[target]
  let saved: Catalog | undefined
  if (catalogPublicKeys.size > 0) {
    try {
      saved = readSavedCatalog(home, target)
    } catch (_unreadableCatalog) {
      // The cache is optional. Unreadable or invalid bytes cannot supply trusted tools.
    }
  }
  if (saved && saved.revision > fallback.revision) return saved
  return structuredClone(fallback)
}

/**
 * Refresh once in the background for the next Host. A failed request leaves the last snapshot in place.
 * @param home - Desktop Host profile directory for this channel.
 * @param target - Local native target.
 * @param signal - Aborted on plugin disposal.
 * @returns After the request and any atomic replacement settle.
 */
export async function refreshCatalog(home: string, target: Target, signal: AbortSignal): Promise<void> {
  const endpoint = catalogFeeds[target]
  if (!endpoint || !catalogPublicKeys.size || signal.aborted) return
  const feed = URL.parse(endpoint)
  if (!feed || feed.protocol !== 'https:' || feed.username || feed.password || feed.hash || feed.search) return
  try {
    await refreshFromFeed(home, target, endpoint, signal)
  } catch (_refreshFailed) {
    // Offline, cancellation, malformed responses and local storage failures leave the active snapshot unchanged.
  }
}

async function refreshFromFeed(home: string, target: Target, endpoint: string, signal: AbortSignal): Promise<void> {
  const response = await fetch(endpoint, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  })
  if (response.status !== 200 || !response.body) return
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > maxEnvelopeBytes) return
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  const incoming = supportedCatalog(target, JSON.parse(bytes.toString('utf8')))
  signal.throwIfAborted()
  if (!incoming || incoming.revision <= activeCatalog(home, target).revision) return
  // One Desktop Host owns this profile. Compare and replace without yielding to another refresh.
  const destination = catalogFile(home, target)
  const temp = destination + '.' + randomUUID()
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, destination)
  } finally {
    rmSync(temp, { force: true })
  }
}

const githubKinds = ['raw', 'release', 'snapshot'] as const
const repositoryPath = '/[A-Za-z0-9-]+/[A-Za-z0-9._-]+'
const publicGitHubPaths = {
  raw: { host: 'raw.githubusercontent.com', path: new RegExp('^' + repositoryPath + '/[^/]+/.+$', 'u') },
  release: { host: 'github.com', path: new RegExp('^' + repositoryPath + '/releases/download/[^/]+/[^/]+$', 'u') },
  snapshot: { host: 'codeload.github.com', path: new RegExp('^' + repositoryPath + '/zip/[a-f0-9]{40}$', 'u') },
}

/** Host-owned GitHub file pin from a curated lock or independent official release record. */
export interface PublicFileRecord {
  /** Category of the pinned artifact. */
  kind: typeof githubKinds[number]
  /** Exact anonymous HTTPS URL at the official GitHub origin. */
  url: string
  /** Complete artifact size in bytes. */
  bytes: number
  /** Lowercase hexadecimal SHA-256 of the full trusted artifact. */
  sha256: string
  /** Exact acceptable HTTP media types in lowercase, without parameters. */
  contentTypes: string[]
}

const publicRecordFields = {
  kind: z.enum(githubKinds),
  url: z.string(),
  bytes: z.int().positive(),
  sha256,
  contentTypes: z.array(z.string().regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u))
    .min(1).max(8).refine(values => unique(values) && !values.includes('text/html') && !values.includes('application/xhtml+xml')),
}

const publicRecordSchema = z.strictObject(publicRecordFields).refine((file) => {
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._~!+%/@-]+$/u.test(file.url)
    || /%(?:2e|2f|5c|25|3f|23)/iu.test(file.url)) return false
  const url = URL.parse(file.url)
  if (!url || url.href !== file.url || url.pathname.includes('//')) return false
  try {
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(decodeURIComponent(url.pathname))) return false
  } catch (cause) {
    if (!(cause instanceof URIError)) throw cause
    return false
  }
  const official = publicGitHubPaths[file.kind]
  return url.hostname === official.host && official.path.test(url.pathname)
    && (file.kind !== 'snapshot' || file.contentTypes.every(type => type === 'application/zip' || type === 'application/octet-stream'))
})

/** Loader input for independently trusted public file pins. */
export const publicFileConfig: Schema<PublicFileRecord> = Schema.object({
  kind: Schema.union([...githubKinds]),
  url: Schema.string(),
  bytes: Schema.natural().min(1).max(Number.MAX_SAFE_INTEGER),
  sha256: Schema.string(),
  contentTypes: Schema.array(Schema.string()),
})

/** Loader input for an optional release-signed GitHub mirror manifest. */
export const publicMirrorConfig: Schema<Envelope> = Schema.object({
  keyId: Schema.string(),
  payload: Schema.string(),
  signature: Schema.string(),
})

const approvedTemplateSchema = z.strictObject({
  kind: z.enum(githubKinds),
  prefix: z.string().refine((value) => {
    const url = URL.parse(value)
    return url !== null && url.href === value && url.protocol === 'https:' && !url.port
      && !url.username && !url.password && !url.search && !url.hash && hostName.safeParse(url.hostname).success
      && /^https:\/\/[a-z0-9.-]+\/(?:[A-Za-z0-9_-]+\/)*$/u.test(value)
      && !['github.com', 'codeload.github.com', 'raw.githubusercontent.com'].includes(url.hostname)
  }),
  redirects: z.array(hostName).max(8).refine(unique),
})

/** Signed routing rule prepending an approved HTTPS prefix to a pinned public GitHub URL. */
export type PublicMirrorTemplate = z.infer<typeof approvedTemplateSchema>

const publicMirrorSchema = z.strictObject({
  format: z.literal('dsh-github-mirrors-v1'),
  templates: z.array(approvedTemplateSchema).max(8)
    .refine(items => unique(items.map(item => item.kind + '/' + new URL(item.prefix).hostname))),
})

const sourceCommit = '4685409e619be8894b1c23c900d09bf05a95d887'
const builtinPublicFiles: PublicFileRecord[] = [{
  url: 'https://raw.githubusercontent.com/caiqianzhang/dsh-cn-mirror/' + sourceCommit + '/LICENSE',
  kind: 'raw',
  bytes: 1062,
  sha256: 'd2fc8883e9245641c24194da1c96c695d8139693f42ee259ca479714c2cb725a',
  contentTypes: ['text/plain'],
}, {
  url: 'https://codeload.github.com/caiqianzhang/dsh-cn-mirror/zip/' + sourceCommit,
  kind: 'snapshot',
  bytes: 62088,
  sha256: '27d213816a8855f86c36a02914c5d8d852e9e26fc1f37ba23e40cc82af87d9f3',
  contentTypes: ['application/zip', 'application/octet-stream'],
}]

/** Public GitHub file records and routes selected by this Host. */
export interface PublicCatalog {
  readonly files: ReadonlyMap<string, PublicFileRecord>
  readonly templates: readonly PublicMirrorTemplate[]
}

/**
 * Validate locally supplied pins and authenticate the optional mirror manifest before mounting tools.
 * @param records - Additional exact URL pins installed by a trusted Host operator.
 * @param manifest - Optional release-signed GitHub mirror rules. An absent manifest enables direct requests only.
 * @returns Host-owned lookup of exact pins and matching route rules.
 */
export function selectPublicCatalog(records: readonly PublicFileRecord[], manifest: Envelope | undefined): PublicCatalog {
  const parsed = z.array(publicRecordSchema).max(32)
    .refine(items => unique(items.map(item => item.url))).safeParse([...builtinPublicFiles, ...records])
  if (!parsed.success) throw new HarnessError('The Host public file catalog has an invalid or duplicate pin.', 'CN_GITHUB_CATALOG_INVALID')
  const files = new Map(parsed.data.map(file => [file.url, file]))
  if (!manifest) return { files, templates: [] }
  const mirrors = publicMirrorSchema.safeParse(signedJson(manifest))
  if (!mirrors.success) throw new HarnessError('The Host GitHub mirror manifest is invalid or lacks a trusted signature.', 'CN_GITHUB_CATALOG_INVALID')
  return { files, templates: mirrors.data.templates }
}
