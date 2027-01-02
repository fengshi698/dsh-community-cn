/**
 * Community overlay wrapper for the built-in `http` WebFetchProvider: delegates every standard request to
 * `@deepseek-ai/dsh-web-fetch-http` while routing anonymous public GitHub Raw, Blob, API, and repository/tree pages
 * through ranked `PublicGithubRoute` mirrors without modifying `packages/web/*`.
 */

import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { WebError, type WebFetchProvider, type WebFetchRequest, type WebFetchResult } from '@deepseek-ai/dsh-web'
import {
  DEFAULT_USER_AGENT,
  HttpFetchProvider,
  LOCAL_FETCH_PROVIDER_ID,
  type HttpFetchLimits,
} from '@deepseek-ai/dsh-web-fetch-http'

const MIRROR_ATTEMPT_TIMEOUT_MS = 8_000
const GITHUB_REPO_TREE_PATH = /^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree\/([^/]+)(?:\/(.+))?)?)?\/?$/u
const GITHUB_BLOB_OR_RAW_PATH = /^\/([\w.-]+)\/([\w.-]+)\/(?:blob|raw)\/([^/]+)\/(.+)$/u
const README_OR_SKILL_FILE = /^(?:readme(?:\.md|\.markdown)?|skill\.md)$/iu
const RESERVED_GITHUB_OWNERS = new Set([
  'settings', 'notifications', 'login', 'signup', 'orgs', 'topics',
  'explore', 'marketplace', 'pulls', 'issues', 'search',
])

const DEFAULT_HTTP_FETCH_LIMITS: HttpFetchLimits = {
  maxResponseBytes: 5_000_000,
  maxBodyChars: 100_000,
  timeoutMs: 30_000,
  maxRedirects: 5,
  userAgent: DEFAULT_USER_AGENT,
}

interface GithubContentEntry {
  readonly name: string
  readonly path: string
  readonly type: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseGithubTreeTarget(url: URL): { owner: string; repo: string; ref?: string; subpath: string } | undefined {
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.search !== '' || url.hash !== '') return undefined
  if (url.pathname.includes('//')) return undefined
  const match = GITHUB_REPO_TREE_PATH.exec(url.pathname)
  const owner = match?.[1]
  const repo = match?.[2]
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined
  if (RESERVED_GITHUB_OWNERS.has(owner.toLowerCase())) return undefined
  const ref = match[3]
  const subpath = (match[4] ?? '').replace(/\/+$/u, '')
  return ref === undefined ? { owner, repo, subpath } : { owner, repo, ref, subpath }
}

function parseContentEntries(payload: unknown): GithubContentEntry[] | undefined {
  if (!Array.isArray(payload)) return undefined
  const entries: GithubContentEntry[] = []
  for (const item of payload) {
    if (!isRecord(item)) continue
    if (typeof item.name === 'string' && typeof item.path === 'string' && typeof item.type === 'string') {
      entries.push({ name: item.name, path: item.path, type: item.type })
    }
  }
  return entries
}

function normalizeGithubFileUrl(url: string): string {
  const parsed = URL.parse(url)
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.search !== '' || parsed.hash !== '') {
    return url
  }
  const match = GITHUB_BLOB_OR_RAW_PATH.exec(parsed.pathname)
  if (!match) return url
  return `https://raw.githubusercontent.com/${match[1] as string}/${match[2] as string}/${match[3] as string}/${match[4] as string}`
}

function isRetryableMirrorStatus(status: number): boolean {
  return status === 403 || status === 408 || status === 429 || status >= 500
}

function isRetryableMirrorError(error: unknown): boolean {
  return error instanceof WebError && (
    error.code === 'WEB_NETWORK_ERROR'
    || error.code === 'WEB_FETCH_TIMEOUT'
    || error.code === 'WEB_REDIRECT_BLOCKED'
    || error.code === 'WEB_PROVIDER_ERROR'
  )
}

/**
 * Anonymous `http` WebFetchProvider enhanced with public GitHub mirror failover and repository/tree synthesis.
 */
export class CommunityHttpFetchProvider implements WebFetchProvider {
  readonly id = LOCAL_FETCH_PROVIDER_ID
  readonly description: NonNullable<WebFetchProvider['description']>
  private readonly inner: HttpFetchProvider
  private readonly limits: HttpFetchLimits

  /**
   * @param publicGithub - Optional public GitHub route ranking mirrors and recording outcomes.
   * @param limits - Transport and response limits forwarded to the underlying `HttpFetchProvider`.
   */
  constructor(
    private readonly publicGithub?: () => PublicGithubRoute | undefined,
    limits: HttpFetchLimits = DEFAULT_HTTP_FETCH_LIMITS,
  ) {
    this.limits = limits
    this.inner = new HttpFetchProvider(limits)
    this.description = this.inner.description
  }

  /** Anonymous HTTP fetching requires no credentials. */
  available(): boolean {
    return this.inner.available()
  }

  /**
   * Fetch one URL, accelerating anonymous public GitHub targets through mirrors before falling back to direct HTTP.
   * @param request - Fetch request containing the target URL.
   * @param signal - Optional caller cancellation signal.
   * @returns Classified and bounded WebFetchResult.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    const route = this.publicGithub?.()
    if (!route) return this.inner.fetch(request, signal)

    const parsed = URL.parse(request.url)
    if (parsed && parsed.username === '' && parsed.password === '') {
      const treeTarget = parseGithubTreeTarget(parsed)
      if (treeTarget && route.urls(`https://api.github.com/repos/${treeTarget.owner}/${treeTarget.repo}`).length > 1) {
        const synthesized = await this.tryFetchGithubTree(parsed, treeTarget, route, signal)
        if (synthesized !== undefined) return synthesized
      }
      const normalized = normalizeGithubFileUrl(parsed.href)
      const candidates = route.urls(normalized)
      if (candidates.length > 1) {
        return this.fetchAcrossCandidates(normalized, candidates, route, signal)
      }
    }
    return this.inner.fetch(request, signal)
  }

  private async fetchCandidateTimed(
    candidate: string, route: PublicGithubRoute, attemptSignal: AbortSignal | undefined,
  ): Promise<WebFetchResult> {
    const started = performance.now()
    try {
      const result = await this.inner.fetch({ url: candidate }, attemptSignal)
      const ok = result.statusCode >= 200 && result.statusCode < 400
      if (ok || isRetryableMirrorStatus(result.statusCode)) {
        const size = Math.max(1, result.body.content.length)
        route.record(candidate, ok, performance.now() - started, size)
      }
      return result
    } catch (error: unknown) {
      if (isRetryableMirrorError(error)) {
        route.record(candidate, false, performance.now() - started)
      }
      throw error
    }
  }

  private async fetchAcrossCandidates(
    canonicalTarget: string,
    candidates: readonly string[],
    route: PublicGithubRoute,
    signal: AbortSignal | undefined,
  ): Promise<WebFetchResult> {
    let lastError: unknown
    let lastResult: WebFetchResult | undefined
    for (const [index, candidate] of candidates.entries()) {
      signal?.throwIfAborted()
      const hasFallback = index < candidates.length - 1
      const timeoutSignal = AbortSignal.timeout(MIRROR_ATTEMPT_TIMEOUT_MS)
      let attemptSignal: AbortSignal | undefined
      if (hasFallback) {
        attemptSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      } else {
        attemptSignal = signal
      }
      try {
        const result = await this.fetchCandidateTimed(candidate, route, attemptSignal)
        const isMirror = candidate !== canonicalTarget
        if (isMirror && isRetryableMirrorStatus(result.statusCode) && hasFallback) {
          lastResult = result
          continue
        }
        return isMirror ? { ...result, url: canonicalTarget } : result
      } catch (error: unknown) {
        if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
        lastError = error
        if (hasFallback && isRetryableMirrorError(error)) continue
        throw error
      }
    }
    if (lastResult !== undefined) return lastResult
    throw lastError instanceof Error ? lastError : new WebError('all mirror candidates failed', 'WEB_NETWORK_ERROR')
  }

  private async fetchMirrorOnly(
    canonicalTarget: string,
    route: PublicGithubRoute,
    signal: AbortSignal | undefined,
    retryOn404 = false,
  ): Promise<WebFetchResult | undefined> {
    const mirrors = route.urls(canonicalTarget).filter(candidate => candidate !== canonicalTarget)
    for (const candidate of mirrors) {
      if (signal?.aborted) return undefined
      const timeout = AbortSignal.timeout(MIRROR_ATTEMPT_TIMEOUT_MS)
      const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
      try {
        const result = await this.fetchCandidateTimed(candidate, route, attemptSignal)
        if (result.statusCode >= 200 && result.statusCode < 300) return { ...result, url: canonicalTarget }
        if (result.statusCode === 404 && !retryOn404) return undefined
      } catch (_mirrorError) {
        if (signal?.aborted) return undefined
      }
    }
    return undefined
  }

  private async tryFetchGithubTree(
    originalUrl: URL,
    target: { owner: string; repo: string; ref?: string; subpath: string },
    route: PublicGithubRoute,
    signal: AbortSignal | undefined,
  ): Promise<WebFetchResult | undefined> {
    const repoApiUrl = `https://api.github.com/repos/${target.owner}/${target.repo}`
    const repoMetaRes = await this.fetchMirrorOnly(repoApiUrl, route, signal)
    let defaultBranch = target.ref
    let description = ''
    if (repoMetaRes?.body.kind === 'text') {
      let meta: unknown
      try { meta = JSON.parse(repoMetaRes.body.content) }
      catch (_invalidJson) { /* ignore non-JSON gateway responses */ }
      if (isRecord(meta)) {
        if (defaultBranch === undefined && typeof meta.default_branch === 'string' && meta.default_branch !== '') {
          defaultBranch = meta.default_branch
        }
        if (typeof meta.description === 'string') description = meta.description
      }
    }
    const branch = defaultBranch ?? 'main'
    const encodedSubpath = target.subpath === '' ? '' : `/${target.subpath}`
    const contentsUrl = `https://api.github.com/repos/${target.owner}/${target.repo}/contents${encodedSubpath}?ref=${encodeURIComponent(branch)}`
    const contentsRes = await this.fetchMirrorOnly(contentsUrl, route, signal)
    if (contentsRes?.body.kind !== 'text') return undefined
    let parsedContents: unknown
    try { parsedContents = JSON.parse(contentsRes.body.content) }
    catch (_invalidJson) { return undefined }
    const entries = parseContentEntries(parsedContents)
    if (!entries) return undefined

    const lines: string[] = [`# ${target.owner}/${target.repo}${encodedSubpath} (${branch})`]
    if (description !== '') lines.push('', description)
    lines.push('', '## Files')
    for (const entry of entries) {
      const suffix = entry.type === 'dir' ? '/' : ''
      lines.push(`- ${entry.path}${suffix}`)
    }

    const docFiles = entries.filter(entry => entry.type === 'file' && README_OR_SKILL_FILE.test(entry.name)).slice(0, 2)
    for (const doc of docFiles) {
      const rawUrl = `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${branch}/${doc.path}`
      const rawRes = await this.fetchMirrorOnly(rawUrl, route, signal, true)
      if (rawRes?.body.kind === 'text' && rawRes.body.content.trim() !== '') {
        lines.push('', `## ${doc.path}`, '', rawRes.body.content)
      }
    }

    const fullText = lines.join('\n')
    const truncated = fullText.length > this.limits.maxBodyChars
    const content = truncated ? fullText.slice(0, this.limits.maxBodyChars) : fullText
    return {
      statusCode: 200,
      url: originalUrl.toString(),
      body: { kind: 'text', content },
      truncated,
    }
  }
}
