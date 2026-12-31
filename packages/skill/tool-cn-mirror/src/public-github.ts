/** Anonymous GitHub URL routing and managed Git environment for Desktop plugin management and market browsing. */

import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { MirrorHealth } from './health.ts'
import type { ToolStore } from './prepare.ts'
import { toolEnv } from './resolve.ts'
import type { Run } from './run.ts'

const MIRROR_PREFIX = 'https://gh-proxy.com/'
const MIRROR_HEALTH_KEY = 'plugin-github:gh-proxy'
const DIRECT_HEALTH_KEY = 'plugin-github:direct'

const RAW_PATH = /^\/[\w.-]+\/[\w.-]+\/.+$/u
const GITHUB_GIT_PATH = /^\/[\w.-]+\/[\w.-]+(?:\.git)?(?:\/info\/refs)?$/u
const GITHUB_ASSET_PATH = /^\/[\w.-]+\/[\w.-]+\/(?:releases\/download\/[^/]+\/[^/]+|archive\/.+)$/u
const CODELOAD_PATH = /^\/([\w.-]+)\/([\w.-]+)\/(tar\.gz|zip)\/([\w./-]+)$/u

function mirrorPair(url: string): { readonly canonical: string; readonly mirrored: string } | undefined {
  const parsed = URL.parse(url)
  if (!parsed || parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return undefined
  }
  if (parsed.pathname.includes('//')) return undefined
  if (parsed.hostname === 'raw.githubusercontent.com' && parsed.search === '' && RAW_PATH.test(parsed.pathname)) {
    return { canonical: parsed.href, mirrored: MIRROR_PREFIX + parsed.href }
  }
  if (parsed.hostname === 'github.com') {
    const validGit = (parsed.search === '' || parsed.search === '?service=git-upload-pack') && GITHUB_GIT_PATH.test(parsed.pathname)
    const validAsset = parsed.search === '' && GITHUB_ASSET_PATH.test(parsed.pathname)
    if (validGit || validAsset) return { canonical: parsed.href, mirrored: MIRROR_PREFIX + parsed.href }
    return undefined
  }
  if (parsed.hostname === 'codeload.github.com' && parsed.search === '') {
    const match = CODELOAD_PATH.exec(parsed.pathname)
    if (match) {
      const mirrored = `${MIRROR_PREFIX}https://github.com/${match[1] as string}/${match[2] as string}/archive/${match[4] as string}.${match[3] as string}`
      return { canonical: parsed.href, mirrored }
    }
  }
  return undefined
}

/**
 * Create the Host-scoped public GitHub accelerator for plugin management and plugin market discovery.
 * @param store - Verified community tool store owning on-demand portable Git.
 * @param runFor - Host runner bound to the community store allowance.
 * @param healthWindowMs - Observation retention window in milliseconds.
 * @returns Route provider supplying mirror-ranked candidate URLs and managed Git environment variables.
 */
export function createPublicGithubRoute(
  store: Pick<ToolStore, 'prepare' | 'launchEnvironment'>,
  runFor: (signal: AbortSignal) => Run,
  healthWindowMs: number,
): PublicGithubRoute {
  const health = new MirrorHealth(healthWindowMs)
  return {
    urls(url: string): readonly string[] {
      const pair = mirrorPair(url)
      if (!pair) return [url]
      const ranked = health.rank([
        { url: pair.mirrored, healthKey: MIRROR_HEALTH_KEY },
        { url: pair.canonical, healthKey: DIRECT_HEALTH_KEY },
      ])
      return ranked.map(entry => entry.url)
    },
    record(candidate: string, ok: boolean, elapsedMs: number, bytes?: number): void {
      const key = candidate.startsWith(MIRROR_PREFIX) ? MIRROR_HEALTH_KEY : DIRECT_HEALTH_KEY
      health.record(key, ok ? 'success' : 'network', Math.max(1, elapsedMs), Math.max(1, bytes ?? 1))
    },
    async gitEnvironment(signal: AbortSignal): Promise<Readonly<Record<string, string>>> {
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
  }
}
