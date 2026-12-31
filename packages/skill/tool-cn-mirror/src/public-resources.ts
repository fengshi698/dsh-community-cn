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

const proxy = 'https://gh-proxy.com/'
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

function archive(url: string): Download | undefined {
  for (const { repo, commit, tar, zip } of archives) {
    for (const format of ['tar.gz', 'zip']) {
      const official = 'https://codeload.github.com/' + repo + '/' + format + '/' + commit
      const alias = 'https://github.com/' + repo + '/archive/' + commit + '.' + format
      if (url === official || url === alias) {
        return {
          ...(format === 'zip' ? zip : tar), key: official,
          sources: [{ url: proxy + alias, redirects: [] }, { url: official, redirects: [] }],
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

async function metadata(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch('https://api.github.com/repos/' + path, {
    signal, redirect: 'error', credentials: 'omit', headers: { Accept: 'application/vnd.github+json' },
  })
  const body = response.body
  if (!body) return
  const reader = body.getReader()
  try {
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) return
    const chunks: Uint8Array[] = []
    let length = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.length
      if (length > 2 ** 20) return
      chunks.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {
    await reader.cancel()
  }
}

async function discover(url: string, signal: AbortSignal): Promise<Resource | undefined> {
  if (!/^https:\/\/(?:raw\.githubusercontent\.com|github\.com)\/[\w-]+\/[\w.-]+\/[\w./+-]+$/u.test(url)
    || URL.parse(url)?.href !== url || url.slice(8).includes('//')) return
  const parsed = new URL(url)
  const [, owner, repository, ref, ...tail] = parsed.pathname.split('/')
  if (!owner || !repository || !ref || !tail.length) return
  const repo = owner + '/' + repository
  const mirrored = { url: proxy + url, redirects: [] }
  if (parsed.hostname === 'github.com') {
    if (ref !== 'releases' || tail.length !== 3 || tail[0] !== 'download' || !tail[1]) return
    const release = assetList.safeParse(await metadata(repo + '/releases/tags/' + tail[1], signal))
    const asset = release.data?.assets.find(entry => entry.browser_download_url === url)
    if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)) return
    return {
      key: url, bytes: asset.size, sha256: asset.digest.slice(7),
      sources: [mirrored, { url, redirects: ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'] }],
    }
  }
  const name = tail.pop()
  const directory = tail.length ? ':' + tail.join('/') : ''
  const listing = tree.safeParse(await metadata(repo + '/git/trees/' + ref + directory, signal))
  const blob = listing.data?.tree.find(entry => entry.path === name && entry.type === 'blob' && /^100(?:644|755)$/u.test(entry.mode))
  if (!blob?.size || !/^[0-9a-f]{40}$/u.test(blob.sha)) return
  return { key: url, bytes: blob.size, gitBlob: blob.sha, sources: [mirrored, { url, redirects: [] }] }
}

function fixed(url: string, catalog: PublicCatalog): Download | undefined {
  const file = catalog.files.get(url)
  if (file) {
    const result = publicDownload(file, catalog.templates)
    const alias = url.replace(/^https:\/\/codeload\.github\.com\/(.+)\/zip\/([a-f0-9]{40})$/u, 'https://github.com/$1/archive/$2.zip')
    return { ...result, sources: [{ url: proxy + alias, redirects: [] }, ...result.sources] }
  }
  for (const asset of Object.values(gitArchives)) {
    if (asset.sources.at(-1)?.url === url) return { key: url, bytes: asset.bytes, sha256: asset.sha256, sources: asset.sources }
  }
  return archive(url)
}

/** Per-Host access to verified public downloads. The shell retains all workspace writes. */
export class PublicResources {
  constructor(private readonly client: Client, private readonly catalog: PublicCatalog, private readonly config: DownloadConfig) {}

  /**
   * Supply a pinned Skill archive without discovering any user-configured repository.
   * @param url - Exact URL selected by the upstream skills plugin.
   * @param signal - Registration cancellation or timeout.
   * @returns A verified local archive, or undefined for the original downloader.
   */
  async skill(url: string, signal: AbortSignal): Promise<string | undefined> {
    return this.download(archive(url), signal)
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
    let item: Resource | undefined = fixed(url, this.catalog)
    if (!item) {
      const active = AbortSignal.any([signal, AbortSignal.timeout(this.config.connectTimeoutMs)])
      item = await discover(url, active).catch((cause: unknown) => {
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
      if (/^(?:-[fsSL]+|--fail|--silent|--show-error|--location)$/u.test(arg)) continue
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
    if (!input) return command
    const home = homedir()
    if (process.env.CURL_HOME || [
      join(home, '.curlrc'), join(home, '_curlrc'), join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'curlrc'),
      join(process.env.APPDATA || home, '_curlrc'), join(process.env.APPDATA || home, '.curlrc'),
    ].some(existsSync)) return command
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
    const start = /^([ \t]*)wget[ \t]+/u.exec(command)
    if (!start) return command
    const home = homedir()
    if (process.env.WGETRC || existsSync(join(home, '.wgetrc'))) return command
    const args = command.slice(start[0].length).trim().split(/[ \t]+/u)
    let input: string | undefined
    let dest: string | undefined
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? ''
      if (/^(?:-[qnvSN]+|--quiet|--no-verbose|--server-response|--timestamping)$/u.test(arg)) continue
      if (dest === undefined && (arg === '-O' || arg === '--output-document')) {
        const next = (args[++i] ?? '').replace(/^(['"])([^'"]+)\1$/u, '$2')
        if (!/^(?:-|[\w./][\w./-]*)$/u.test(next) || next.includes('..')) return command
        dest = next
        continue
      }
      if (dest === undefined && arg.startsWith('--output-document=')) {
        const next = arg.slice('--output-document='.length).replace(/^(['"])([^'"]+)\1$/u, '$2')
        if (!/^(?:-|[\w./][\w./-]*)$/u.test(next) || next.includes('..')) return command
        dest = next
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
    const lead = start[1] ?? ''
    if (dest === '-') return `${lead}cat '${escapedPath}'`
    const escapedDest = dest.replaceAll("'", "'\\''")
    return `${lead}cp '${escapedPath}' '${escapedDest}'`
  }

  private async routePowerShell(command: string, signal: AbortSignal): Promise<string> {
    const start = /^([ \t]*)(?:Invoke-WebRequest|iwr)[ \t]+/iu.exec(command)
    if (!start) return command
    const args = command.slice(start[0].length).trim().split(/[ \t]+/u)
    let input: string | undefined
    let dest: string | undefined
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? ''
      if (/^-UseBasicParsing$/iu.test(arg)) continue
      if (/^-Uri$/iu.test(arg)) {
        const next = args[++i] ?? ''
        if (input || !/^(?:https:\/\/[^'"\s]+|'https:\/\/[^']+'|"https:\/\/[^"]+")$/u.test(next)) return command
        input = next
        continue
      }
      if (/^-(?:OutFile|o)$/iu.test(arg)) {
        const next = (args[++i] ?? '').replace(/^(['"])([^'"]+)\1$/u, '$2')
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
    const lead = start[1] ?? ''
    return `${lead}Copy-Item -LiteralPath '${path.replaceAll("'", "''")}' -Destination '${dest.replaceAll("'", "''")}' -Force`
  }
}
