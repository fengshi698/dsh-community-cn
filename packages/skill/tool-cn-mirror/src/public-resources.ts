/** Anonymous GitHub files admitted by a bundled digest or an exact entry from GitHub's public API. */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { PublicCatalog } from './catalog.ts'
import { publicDownload } from './github-download.ts'
import { gitArchives } from './optional-assets.ts'
import type { createTransport, Download, DownloadConfig } from './transport.ts'

type Client = ReturnType<typeof createTransport>
type Resource = Parameters<Client['fetchVerified']>[0]

const DEFAULT_PROXY = 'https://gh-proxy.com/'
const archives = [
  {
    repo: 'WecomTeam/wecom-cli', commit: '078e7e10c2c815734892d60b915f155d39e6687b',
    tar: { bytes: 1327899, sha256: 'db5a6e2f88cc297e0e98a0770cf1a1c5b5013d04f18fa9b1b26a97e8764e3a52' },
    zip: { bytes: 1855973, sha256: '220de16f6fdf9e982455bcd55722e4dc2c3f8cc9afe9f68e865acd997f4d8ee7' },
  },
  {
    repo: 'TencentCloud/tencentmeeting-cli', commit: 'fae35f62615d2b9edf2fa3683957bbaab872e00b',
    tar: { bytes: 576575, sha256: '43f8fff6c8ea15024ce39dc2e9623eaa61386ccb43b1a6b5b037a72d095886af' },
    zip: { bytes: 819228, sha256: '4040fe954663409e0571c3eb6bb77e409ca90f18332c9e3ad1132be982df52bc' },
  },
]

function archive(url: string, mirrors: readonly string[]): Download | undefined {
  for (const { repo, commit, tar, zip } of archives) {
    for (const format of ['tar.gz', 'zip']) {
      const official = 'https://codeload.github.com/' + repo + '/' + format + '/' + commit
      const alias = 'https://github.com/' + repo + '/archive/' + commit + '.' + format
      if (url === official || url === alias) {
        return {
          ...(format === 'zip' ? zip : tar), key: official,
          sources: [...mirrors.map(prefix => ({ url: prefix + alias, redirects: [] })), { url: official, redirects: [] }],
        }
      }
    }
  }
}

const assetList = z.object({
  assets: z.array(z.object({ browser_download_url: z.string(), size: z.int(), digest: z.string().nullish() })),
})
const tree = z.object({
  truncated: z.literal(false),
  tree: z.array(z.object({ path: z.string(), type: z.string(), mode: z.string(), sha: z.string(), size: z.int().optional() })),
})

async function fetchApiJson(url: string, signal: AbortSignal): Promise<{ status: number; json?: unknown }> {
  const response = await fetch(url, {
    signal, redirect: 'error', credentials: 'omit', headers: { Accept: 'application/vnd.github+json' },
  })
  const body = response.body
  if (!body) return { status: response.status }
  const reader = body.getReader()
  try {
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      return { status: response.status }
    }
    const chunks: Uint8Array[] = []
    let length = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.length
      if (length > 2 ** 20) return { status: response.status }
      chunks.push(chunk.value)
    }
    return { status: response.status, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  } finally {
    await reader.cancel()
  }
}

async function metadata(path: string, mirrors: readonly string[], signal: AbortSignal): Promise<unknown> {
  const apiUrl = 'https://api.github.com/repos/' + path
  try {
    const direct = await fetchApiJson(apiUrl, signal)
    return direct.json
  } catch (directError) {
    signal.throwIfAborted()
    if (mirrors.length < 2) throw directError
  }
  // When api.github.com is unreachable at the network layer, cross-check two independent mirrors so no single mirror
  // can forge object digests before fetchVerified validates the downloaded payload against that digest.
  const [firstMirror, secondMirror] = mirrors
  if (!firstMirror || !secondMirror) return undefined
  const [first, second] = await Promise.all([
    fetchApiJson(firstMirror + apiUrl, signal).catch(() => undefined),
    fetchApiJson(secondMirror + apiUrl, signal).catch(() => undefined),
  ])
  if (first?.json === undefined || second?.json === undefined) return undefined
  return JSON.stringify(first.json) === JSON.stringify(second.json) ? first.json : undefined
}

async function discover(url: string, mirrors: readonly string[], signal: AbortSignal): Promise<Resource | undefined> {
  if (!/^https:\/\/(?:raw\.githubusercontent\.com|github\.com)\/[\w-]+\/[\w.-]+\/[\w./+-]+$/u.test(url)
    || URL.parse(url)?.href !== url || url.slice(8).includes('//')) return
  const parsed = new URL(url)
  const [, owner, repository, first, ...rest] = parsed.pathname.split('/')
  if (!owner || !repository || !first || !rest.length) return
  const repo = owner + '/' + repository
  const mirroredSources = mirrors.map(prefix => ({ url: prefix + url, redirects: [] }))
  let ref = first
  let tail = rest
  if (parsed.hostname === 'github.com') {
    if (first === 'releases') {
      if (rest.length !== 3 || rest[0] !== 'download' || !rest[1]) return
      const release = assetList.safeParse(await metadata(repo + '/releases/tags/' + rest[1], mirrors, signal))
      const asset = release.data?.assets.find(entry => entry.browser_download_url === url)
      if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)) return
      return {
        key: url, bytes: asset.size, sha256: asset.digest.slice(7),
        sources: [...mirroredSources, { url, redirects: ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'] }],
      }
    }
    if ((first === 'raw' || first === 'blob') && rest.length >= 2) {
      ref = rest[0] as string
      tail = rest.slice(1)
    } else {
      return
    }
  }
  const name = tail.pop()
  const directory = tail.length ? ':' + tail.join('/') : ''
  const listing = tree.safeParse(await metadata(repo + '/git/trees/' + ref + directory, mirrors, signal))
  const blob = listing.data?.tree.find(entry => entry.path === name && entry.type === 'blob' && /^100(?:644|755)$/u.test(entry.mode))
  if (!blob?.size || !/^[0-9a-f]{40}$/u.test(blob.sha)) return
  const directRedirects = parsed.hostname === 'github.com' ? ['raw.githubusercontent.com'] : []
  return { key: url, bytes: blob.size, gitBlob: blob.sha, sources: [...mirroredSources, { url, redirects: directRedirects }] }
}

function fixed(url: string, catalog: PublicCatalog, mirrors: readonly string[]): Download | undefined {
  const file = catalog.files.get(url)
  if (file) {
    const result = publicDownload(file, catalog.templates)
    const alias = url.replace(/^https:\/\/codeload\.github\.com\/(.+)\/zip\/([a-f0-9]{40})$/u, 'https://github.com/$1/archive/$2.zip')
    return { ...result, sources: [...mirrors.map(prefix => ({ url: prefix + alias, redirects: [] })), ...result.sources] }
  }
  for (const asset of Object.values(gitArchives)) {
    if (asset.sources.at(-1)?.url === url) return { key: url, bytes: asset.bytes, sha256: asset.sha256, sources: asset.sources }
  }
  return archive(url, mirrors)
}

/**
 * Check whether user-level curl configuration files or `CURL_HOME` exist on disk.
 * @returns True when custom curl configuration could inject headers, proxies, or credentials.
 */
export function hasCustomCurlConfig(): boolean {
  const home = homedir()
  if (process.env.CURL_HOME) return true
  return [
    join(home, '.curlrc'),
    join(home, '_curlrc'),
    join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'curlrc'),
    join(process.env.APPDATA || home, '_curlrc'),
    join(process.env.APPDATA || home, '.curlrc'),
  ].some(existsSync)
}

function cleanWgetOutputDest(raw: string): string | undefined {
  const unquoted = raw.replace(/^(['"])([^'"]+)\1$/u, '$2')
  if (!/^(?:-|[\w./][\w./-]*)$/u.test(unquoted) || unquoted.includes('..')) return undefined
  return unquoted
}

function splitDownloadTail(command: string, pattern: RegExp): { lead: string; args: string[] } | undefined {
  const start = pattern.exec(command)
  if (!start) return undefined
  return {
    lead: start[1] ?? '',
    args: command.slice(start[0].length).trim().split(/[ \t]+/u),
  }
}

/** Per-Host access to verified public downloads. The shell retains all workspace writes. */
export class PublicResources {
  constructor(
    private readonly client: Client,
    private readonly catalog: PublicCatalog,
    private readonly config: DownloadConfig,
    private readonly mirrors: readonly string[] = [DEFAULT_PROXY],
  ) {}

  /**
   * Supply a pinned Skill archive without discovering any user-configured repository.
   * @param url - Exact URL selected by the upstream skills plugin.
   * @param signal - Registration cancellation or timeout.
   * @returns A verified local archive, or undefined for the original downloader.
   */
  async skill(url: string, signal: AbortSignal): Promise<string | undefined> {
    return this.download(archive(url, this.mirrors), signal)
  }

  private async download(item: Resource | undefined, signal: AbortSignal): Promise<string | undefined> {
    if (!item || item.bytes <= 0 || item.bytes > this.config.maxAssetBytes) return
    try {
      return await this.client.fetchVerified({ ...item, orderedSources: true, resume: true }, signal, () => undefined)
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof HarnessError && ['MANAGED_DOWNLOAD_UNAVAILABLE', 'MANAGED_DOWNLOAD_TIMEOUT'].includes(cause.code)) return
      throw cause
    }
  }

  private async resolveVerifiedPath(url: string, signal: AbortSignal): Promise<string | undefined> {
    let item: Resource | undefined = fixed(url, this.catalog, this.mirrors)
    if (!item) {
      const active = AbortSignal.any([signal, AbortSignal.timeout(this.config.connectTimeoutMs)])
      item = await discover(url, this.mirrors, active).catch((cause: unknown) => {
        signal.throwIfAborted()
        if (active.aborted || cause instanceof SyntaxError || cause instanceof TypeError) return undefined
        throw cause
      })
    }
    return this.download(item, signal)
  }

  /**
   * Substitute verified local bytes in a plain curl, wget, or PowerShell Invoke-WebRequest download.
   * Credentials, config flags, scripts and custom destinations stay direct.
   * @param command - Shell input after approval.
   * @param shell - Local shell type.
   * @param signal - Cancellation of the original invocation.
   * @returns Original command or one shell invocation reading verified bytes.
   */
  async route(command: string, shell: string, signal: AbortSignal): Promise<string> {
    if (/[\r\n;&|<>`$]/u.test(command)) return command
    if (shell === 'bash' && /^[ \t]*wget[ \t]+/u.test(command)) {
      return this.routeWget(command, signal)
    }
    if (shell === 'pwsh' && /^[ \t]*(?:Invoke-WebRequest|iwr)[ \t]+/iu.test(command)) {
      return this.routePowerShell(command, signal)
    }
    return this.routeCurl(command, shell, signal)
  }

  private async routeCurl(command: string, shell: string, signal: AbortSignal): Promise<string> {
    const start = /^[ \t]*(curl(?:\.exe)?)[ \t]+/u.exec(command)
    if (!start || (shell === 'pwsh' && start[1] !== 'curl.exe')) return command
    const args = command.slice(start[0].length).trim().split(/[ \t]+/u)
    let input: string | undefined
    let remoteName: string | undefined
    let output = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? ''
      if (/^(?:-[fsSL]+|--fail|--silent|--show-error|--location|--(?:max-time|connect-timeout|retry)=[0-9]+)$/u.test(arg)) continue
      if ((arg === '-m' || arg === '--max-time' || arg === '--connect-timeout' || arg === '--retry') && /^[0-9]+$/u.test(args[i + 1] ?? '')) {
        i++
        continue
      }
      if (!output && /^(?:-[fsSL]*O[fsSL]*|--remote-name)$/u.test(arg)) {
        remoteName = arg
        output = true
        continue
      }
      if (!output && /^(?:-[fsSL]*o|--output)$/u.test(arg)) {
        if (!/^(?:-|[\w./][\w./-]*)$/u.test(args[++i] ?? '')) return command
        output = true
        continue
      }
      if (input || !/^(?:https:\/\/[^'"\s]+|'https:\/\/[^']+'|"https:\/\/[^"]+")$/u.test(arg)) return command
      input = arg
    }
    if (!input || hasCustomCurlConfig()) return command
    const url = input.replace(/^['"]|['"]$/gu, '')
    let invocation = command
    if (remoteName) {
      const name = url.split('/').at(-1)
      if (!name || !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/u.test(name)) return command
      const flags = remoteName === '--remote-name' ? '' : remoteName.slice(1).replace('O', '')
      invocation = command.replace(/([ \t])(?:-[fsSL]*O[fsSL]*|--remote-name)(?=[ \t]|$)/u, '$1-' + flags + 'o ' + name)
    }
    const path = await this.resolveVerifiedPath(url, signal)
    if (!path) return command
    const local = pathToFileURL(path).href.replaceAll("'", '%27')
    return invocation.replace(input, () => "'" + local + "'")
  }

  private async routeWget(command: string, signal: AbortSignal): Promise<string> {
    if (process.env.WGETRC || existsSync(join(homedir(), '.wgetrc'))) return command
    const parsed = splitDownloadTail(command, /^([ \t]*)wget[ \t]+/u)
    if (!parsed) return command
    let input: string | undefined
    let dest: string | undefined
    for (let i = 0; i < parsed.args.length; i++) {
      const arg = parsed.args[i] ?? ''
      if (/^(?:-[qnvSN]+|--quiet|--no-verbose|--server-response|--timestamping|--(?:timeout|tries)=[0-9]+)$/u.test(arg)) continue
      if ((arg === '-T' || arg === '--timeout' || arg === '-t' || arg === '--tries') && /^[0-9]+$/u.test(parsed.args[i + 1] ?? '')) {
        i++
        continue
      }
      if (dest === undefined && (arg === '-O' || arg === '--output-document')) {
        dest = cleanWgetOutputDest(parsed.args[++i] ?? '')
        if (dest === undefined) return command
        continue
      }
      if (dest === undefined && arg.startsWith('--output-document=')) {
        dest = cleanWgetOutputDest(arg.slice('--output-document='.length))
        if (dest === undefined) return command
        continue
      }
      if (input || !/^(?:https:\/\/[^'"\s]+|'https:\/\/[^']+'|"https:\/\/[^"]+")$/u.test(arg)) return command
      input = arg
    }
    if (!input) return command
    const url = input.replace(/^['"]|['"]$/gu, '')
    if (dest === undefined) {
      const base = url.split('/').at(-1)
      if (!base || !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/u.test(base)) return command
      dest = base
    }
    const path = await this.resolveVerifiedPath(url, signal)
    if (!path) return command
    const escapedPath = path.replaceAll("'", "'\\''")
    if (dest === '-') return `${parsed.lead}cat '${escapedPath}'`
    const escapedDest = dest.replaceAll("'", "'\\''")
    return `${parsed.lead}cp '${escapedPath}' '${escapedDest}'`
  }

  private async routePowerShell(command: string, signal: AbortSignal): Promise<string> {
    const parsed = splitDownloadTail(command, /^([ \t]*)(?:Invoke-WebRequest|iwr)[ \t]+/iu)
    if (!parsed) return command
    let input: string | undefined
    let dest: string | undefined
    for (let i = 0; i < parsed.args.length; i++) {
      const arg = parsed.args[i] ?? ''
      if (/^-UseBasicParsing$/iu.test(arg)) continue
      if (/^-Uri$/iu.test(arg)) {
        const next = parsed.args[++i] ?? ''
        if (input || !/^(?:https:\/\/[^'"\s]+|'https:\/\/[^']+'|"https:\/\/[^"]+")$/u.test(next)) return command
        input = next
        continue
      }
      if (/^-(?:OutFile|o)$/iu.test(arg)) {
        const next = (parsed.args[++i] ?? '').replace(/^(['"])([^'"]+)\1$/u, '$2')
        if (dest !== undefined || !/^[\w./\\][\w./\\-]*$/u.test(next) || next.includes('..')) return command
        dest = next
        continue
      }
      if (!arg.startsWith('-') && !input && /^(?:https:\/\/[^'"\s]+|'https:\/\/[^']+'|"https:\/\/[^"]+")$/u.test(arg)) {
        input = arg
        continue
      }
      return command
    }
    if (!input || !dest) return command
    const url = input.replace(/^['"]|['"]$/gu, '')
    const path = await this.resolveVerifiedPath(url, signal)
    if (!path) return command
    return `${parsed.lead}Copy-Item -LiteralPath '${path.replaceAll("'", "''")}' -Destination '${dest.replaceAll("'", "''")}' -Force`
  }
}
