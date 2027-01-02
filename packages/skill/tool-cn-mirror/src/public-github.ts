/** Anonymous GitHub URL routing and managed Git environment for Desktop plugin management, market browsing, and Web fetches. */

import { homedir } from 'node:os'
import { join } from 'node:path'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { MirrorHealth } from './health.ts'
import { readSmallRegularFileSync } from './packages.ts'
import type { ToolStore } from './prepare.ts'
import { toolEnv } from './resolve.ts'
import type { Run } from './run.ts'

/** Default anonymous HTTPS GitHub mirror prefixes tried before falling back to direct GitHub hosts. */
export const PUBLIC_GITHUB_MIRRORS = [
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://hk.gh-proxy.org/',
] as const

const MIRROR_HEALTH_PREFIX = 'plugin-github:'
const DIRECT_HEALTH_KEY = 'plugin-github:direct'
const OFFICIAL_GITHUB_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'api.github.com',
  'codeload.github.com',
])

const RAW_PATH = /^\/[\w.-]+\/[\w.-]+\/.+$/u
const API_REPOS_PATH = /^\/repos\/[\w.-]+\/[\w.-]+(?:\/.*)?$/u
const SAFE_API_QUERY = /^\?[A-Za-z0-9_=&.%+-]+$/u
const CREDENTIAL_QUERY = /(?:^|[?&])(?:access_token|token|client_secret|key)=/iu
const GITHUB_GIT_PATH = /^\/[\w.-]+\/[\w.-]+(?:\.git)?(?:\/info\/refs)?$/u
const GITHUB_ASSET_PATH = /^\/[\w.-]+\/[\w.-]+\/(?:releases\/download\/[^/]+\/[^/]+|archive\/.+|raw\/.+|blob\/.+)$/u
const CODELOAD_PATH = /^\/([\w.-]+)\/([\w.-]+)\/(tar\.gz|zip)\/([\w./-]+)$/u

function mirrorTarget(url: string): { readonly canonical: string; readonly suffix: string } | undefined {
  const parsed = URL.parse(url)
  if (!parsed || parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return undefined
  }
  if (parsed.pathname.includes('//')) return undefined
  if (parsed.hostname === 'raw.githubusercontent.com' && parsed.search === '' && RAW_PATH.test(parsed.pathname)) {
    return { canonical: parsed.href, suffix: parsed.href }
  }
  if (parsed.hostname === 'api.github.com'
    && (parsed.search === '' || (SAFE_API_QUERY.test(parsed.search) && !CREDENTIAL_QUERY.test(parsed.search)))
    && API_REPOS_PATH.test(parsed.pathname)) {
    return { canonical: parsed.href, suffix: parsed.href }
  }
  if (parsed.hostname === 'github.com') {
    const validGit = (parsed.search === '' || parsed.search === '?service=git-upload-pack') && GITHUB_GIT_PATH.test(parsed.pathname)
    const validAsset = parsed.search === '' && GITHUB_ASSET_PATH.test(parsed.pathname)
    if (validGit || validAsset) return { canonical: parsed.href, suffix: parsed.href }
    return undefined
  }
  if (parsed.hostname === 'codeload.github.com' && parsed.search === '') {
    const match = CODELOAD_PATH.exec(parsed.pathname)
    if (match) {
      const suffix = `https://github.com/${match[1] as string}/${match[2] as string}/archive/${match[4] as string}.${match[3] as string}`
      return { canonical: parsed.href, suffix }
    }
  }
  return undefined
}

function hasCustomGithubAuthOrGitMirror(): boolean {
  if (process.env.GIT_CONFIG_COUNT !== undefined || process.env.GIT_CONFIG_PARAMETERS !== undefined) return true
  const home = homedir()
  const netrcFiles = process.platform === 'win32'
    ? [join(home, '_netrc'), join(home, '.netrc')]
    : [join(home, '.netrc')]
  if (netrcFiles.some(file => /\bgithub\.com\b/iu.test(readSmallRegularFileSync(file) ?? ''))) return true
  const xdg = process.env.XDG_CONFIG_HOME || join(home, '.config')
  const gitConfigs = [join(home, '.gitconfig'), join(xdg, 'git', 'config')]
  return gitConfigs.some(file => /\binsteadOf\b/iu.test(readSmallRegularFileSync(file) ?? ''))
}

const MIRROR_PROBE_REPO = 'https://github.com/deepseek-ai/deepseek-harness.git/info/refs?service=git-upload-pack'
const MIRROR_ENV_CACHE_MS = 60_000

/**
 * Create the Host-scoped public GitHub accelerator for plugin management, market discovery, shell clones, and Web fetches.
 * @param store - Verified community tool store owning on-demand portable Git, or undefined on non-binary targets.
 * @param runFor - Host runner bound to the community store allowance, or undefined on non-binary targets.
 * @param healthWindowMs - Observation retention window in milliseconds.
 * @param mirrors - Ordered anonymous HTTPS mirror prefixes ending with `/`.
 * @returns Route provider supplying mirror-ranked candidate URLs and managed Git environment variables.
 */
export function createPublicGithubRoute(
  store: Pick<ToolStore, 'prepare' | 'launchEnvironment'> | undefined,
  runFor: ((signal: AbortSignal) => Run) | undefined,
  healthWindowMs: number,
  mirrors: readonly string[] = PUBLIC_GITHUB_MIRRORS,
): PublicGithubRoute {
  const health = new MirrorHealth(healthWindowMs)
  let cachedMirrorPrefix: { readonly prefix: string | undefined; readonly expiresAt: number } | undefined
  const route: PublicGithubRoute = {
    urls(url: string): readonly string[] {
      const target = mirrorTarget(url)
      if (!target) return [url]
      const choices = [
        ...mirrors.map(prefix => ({ url: prefix + target.suffix, healthKey: MIRROR_HEALTH_PREFIX + prefix })),
        { url: target.canonical, healthKey: DIRECT_HEALTH_KEY },
      ]
      return health.rank(choices).map(entry => entry.url)
    },
    record(candidate: string, ok: boolean, elapsedMs: number, bytes?: number): void {
      const matchedMirror = mirrors.find(prefix => candidate.startsWith(prefix))
      let key: string | undefined
      if (matchedMirror !== undefined) {
        key = MIRROR_HEALTH_PREFIX + matchedMirror
        if (!ok && cachedMirrorPrefix?.prefix === matchedMirror) cachedMirrorPrefix = undefined
      } else {
        const host = URL.parse(candidate)?.hostname
        if (host !== undefined && OFFICIAL_GITHUB_HOSTS.has(host)) key = DIRECT_HEALTH_KEY
      }
      if (key === undefined) return
      health.record(key, ok ? 'success' : 'network', Math.max(1, elapsedMs), Math.max(1, bytes ?? 1))
    },
    async gitEnvironment(signal: AbortSignal): Promise<Readonly<Record<string, string>>> {
      if (!store || !runFor) return {}
      try {
        const ready = await store.prepare({ id: 'git', signal, notify: () => undefined }, runFor(signal))
        if (ready.origin !== 'managed') return {}
        const pathEntries = toolEnv(ready, process.env)
        const launchEntries = await store.launchEnvironment(ready.exe, signal)
        const env: Record<string, string> = {}
        for (const [key, value] of Object.entries({ ...pathEntries, ...launchEntries })) {
          if (typeof value === 'string') env[key] = value
        }
        return env
      } catch (cause) {
        signal.throwIfAborted()
        if (cause instanceof HarnessError) return {}
        throw cause
      }
    },
    async gitMirrorEnvironment(signal: AbortSignal): Promise<Readonly<Record<string, string>>> {
      if (hasCustomGithubAuthOrGitMirror()) return {}
      const now = Date.now()
      if (cachedMirrorPrefix && cachedMirrorPrefix.expiresAt > now) {
        if (!cachedMirrorPrefix.prefix) return {}
        return {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `url.${cachedMirrorPrefix.prefix}https://github.com/.insteadOf`,
          GIT_CONFIG_VALUE_0: 'https://github.com/',
        }
      }
      for (const candidate of route.urls(MIRROR_PROBE_REPO)) {
        const matched = mirrors.find(prefix => candidate.startsWith(prefix))
        if (!matched) continue
        const started = performance.now()
        const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(4_000)])
        try {
          const response = await fetch(candidate, { method: 'GET', redirect: 'follow', credentials: 'omit', signal: attemptSignal })
          const contentType = response.headers.get('content-type') ?? ''
          await response.body?.cancel()
          if (response.status === 200 && contentType.includes('git-upload-pack')) {
            route.record(candidate, true, performance.now() - started, 256)
            cachedMirrorPrefix = { prefix: matched, expiresAt: Date.now() + MIRROR_ENV_CACHE_MS }
            return {
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: `url.${matched}https://github.com/.insteadOf`,
              GIT_CONFIG_VALUE_0: 'https://github.com/',
            }
          }
          route.record(candidate, false, performance.now() - started)
        } catch (_probeError) {
          signal.throwIfAborted()
          route.record(candidate, false, performance.now() - started)
        }
      }
      cachedMirrorPrefix = { prefix: undefined, expiresAt: Date.now() + 15_000 }
      return {}
    },
  }
  return route
}
