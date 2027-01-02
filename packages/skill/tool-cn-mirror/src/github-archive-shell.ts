/**
 * Per-invocation mirror routing for anonymous public GitHub branch/tag/commit archive downloads (`curl`, `wget`,
 * `Invoke-WebRequest` / `iwr`). Private repositories (401/403/404), authenticated calls, and piped scripts stay direct.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { readSmallRegularFileSync } from './packages.ts'
import { hasCustomCurlConfig } from './public-resources.ts'

const ARCHIVE_URL = new RegExp(
  '^https://(?:'
  + 'github\\.com/[\\w.-]+/[\\w.-]+/archive/[\\w./-]+\\.(?:zip|tar\\.gz)'
  + '|codeload\\.github\\.com/[\\w.-]+/[\\w.-]+/(?:zip|tar\\.gz)/[\\w./-]+'
  + ')$',
  'u',
)

const AUTH_OR_CONFIG_FLAG = /^(?:-[a-z]*[HKub][a-z]*|--(?:header|user|cookie|config|netrc|oauth2-bearer)(?:=|$)|-Headers$|-Credential$)/iu

function hasGithubNetrcOrRcConfig(tool: 'curl' | 'wget' | 'iwr'): boolean {
  const home = homedir()
  const netrcFiles = process.platform === 'win32'
    ? [join(home, '_netrc'), join(home, '.netrc')]
    : [join(home, '.netrc')]
  if (netrcFiles.some(file => /\bgithub\.com\b/iu.test(readSmallRegularFileSync(file) ?? ''))) return true
  if (tool === 'curl') return hasCustomCurlConfig()
  if (tool === 'wget') {
    return Boolean(process.env.WGETRC) || existsSync(join(home, '.wgetrc'))
  }
  return false
}

function extractArchiveToken(
  segment: string,
  shell: 'bash' | 'pwsh',
): { tool: 'curl' | 'wget' | 'iwr'; token: string; url: string; requiresOutput: boolean } | undefined {
  if (/[\r\n;&|<>`$]/u.test(segment)) return undefined
  const trimmed = segment.trim()
  let tool: 'curl' | 'wget' | 'iwr' | undefined
  if (/^curl(?:\.exe)?[ \t]+/iu.test(trimmed)) {
    if (shell === 'pwsh' && !/^curl\.exe[ \t]+/iu.test(trimmed)) return undefined
    tool = 'curl'
  } else if (shell === 'bash' && /^wget[ \t]+/u.test(trimmed)) {
    tool = 'wget'
  } else if (shell === 'pwsh' && /^(?:Invoke-WebRequest|iwr)[ \t]+/iu.test(trimmed)) {
    tool = 'iwr'
  }
  if (!tool) return undefined

  const tokens = trimmed.split(/[ \t]+/u)
  let foundToken: string | undefined
  let foundUrl: string | undefined
  let hasOutputFlag = tool === 'wget'
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i] ?? ''
    if (AUTH_OR_CONFIG_FLAG.test(token)) return undefined
    if (tool === 'curl' && (/^(?:-[fsSL]*[oO][fsSL]*|--output|--remote-name)$/u.test(token) || token.startsWith('--output='))) {
      const next = tokens[i + 1] ?? ''
      if ((token === '-o' || token === '--output' || /^-[fsSL]+o$/u.test(token)) && next === '-') return undefined
      hasOutputFlag = true
    }
    if (tool === 'wget' && ((token === '-O' && (tokens[i + 1] ?? '') === '-') || token === '--output-document=-')) {
      return undefined
    }
    if (tool === 'iwr' && /^-(?:OutFile|o)$/iu.test(token)) {
      hasOutputFlag = true
    }
    const stripped = token.replace(/^(['"])(.*)\1$/u, '$2')
    if ( stripped.startsWith('http://') || stripped.startsWith('https://')) {
      if (foundUrl !== undefined) return undefined
      if (!ARCHIVE_URL.test(stripped) || stripped.slice(8).includes('//')) return undefined
      foundToken = token
      foundUrl = stripped
    }
  }
  if (!foundToken || !foundUrl || !hasOutputFlag) return undefined
  return { tool, token: foundToken, url: foundUrl, requiresOutput: hasOutputFlag }
}

async function probeMirrorArchive(
  url: string,
  publicGithub: PublicGithubRoute,
  connectTimeoutMs: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const candidates = publicGithub.urls(url)
  if (candidates.length <= 1) return undefined
  for (const candidate of candidates) {
    if (candidate === url) continue
    const started = performance.now()
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(connectTimeoutMs, 5_000))])
    try {
      const response = await fetch(candidate, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        redirect: 'follow',
        credentials: 'omit',
        signal: attemptSignal,
      })
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      await response.body?.cancel()
      if ((response.status === 200 || response.status === 206) && !contentType.includes('text/html')) {
        publicGithub.record(candidate, true, performance.now() - started, 1)
        return candidate
      }
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        return undefined
      }
      publicGithub.record(candidate, false, performance.now() - started)
    } catch (_probeError) {
      signal.throwIfAborted()
      publicGithub.record(candidate, false, performance.now() - started)
    }
  }
  return undefined
}

/**
 * Rewrite an anonymous public GitHub archive download command (`curl`, `wget`, `iwr`) to the fastest reachable mirror.
 * @param segment - Single simple shell command segment.
 * @param shell - Target shell dialect (`bash` or `pwsh`).
 * @param publicGithub - Optional Host mirror route provider.
 * @param connectTimeoutMs - Per-candidate probe budget in milliseconds.
 * @param signal - Caller cancellation signal.
 * @returns Rewritten command using a verified mirror URL, or the original segment when ineligible/private.
 */
export async function routeGithubArchiveDownload(
  segment: string,
  shell: 'bash' | 'pwsh',
  publicGithub: PublicGithubRoute | undefined,
  connectTimeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (!publicGithub) return segment
  const parsed = extractArchiveToken(segment, shell)
  if (!parsed || hasGithubNetrcOrRcConfig(parsed.tool)) return segment
  const mirrorUrl = await probeMirrorArchive(parsed.url, publicGithub, connectTimeoutMs, signal)
  if (!mirrorUrl) return segment
  const quote = parsed.token.startsWith("'") || parsed.token.startsWith('"') ? parsed.token[0] as string : "'"
  const replacement = `${quote}${mirrorUrl}${quote}`
  return segment.replace(parsed.token, () => replacement)
}
