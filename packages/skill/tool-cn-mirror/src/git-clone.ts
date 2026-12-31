/** Per-invocation mirror routing for anonymous public GitHub `git clone` commands in local shells. */
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { missing } from './store.ts'

const GITHUB_CLONE_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u
const VALUE_FLAGS = new Set([
  '-b', '--branch', '-o', '--origin', '--depth', '--shallow-since', '--shallow-exclude',
  '-j', '--jobs', '--filter', '--separate-git-dir', '--server-option', '--bundle-uri',
])
const BLOCKED_FLAGS = /^(?:-c|--config(?:=|$)|--config-env(?:=|$)|-u|--upload-pack(?:=|$)|--reference(?:-if-able)?(?:=|$)|--dissociate$)/u

async function fileExists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (cause: unknown) => !missing(cause))
}

async function hasCustomGithubGitConfig(home: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.GIT_CONFIG_GLOBAL || env.GIT_CONFIG_COUNT) return true
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config')
  const netrc = await Promise.all([join(home, '.netrc'), join(home, '_netrc')].map(fileExists))
  if (netrc.some(Boolean)) return true
  for (const configPath of [join(home, '.gitconfig'), join(xdg, 'git', 'config')]) {
    const stat = await lstat(configPath).catch((cause: unknown) => {
      if (missing(cause)) return undefined
      throw cause
    })
    if (!stat) continue
    if (!stat.isFile() || stat.size > 64 * 1024) return true
    const handle = await open(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const buf = Buffer.alloc(stat.size + 1)
      if ((await handle.read(buf)).bytesRead !== stat.size) return true
      const text = buf.toString('utf8', 0, stat.size)
      if (/insteadOf\s*=\s*["']?https?:\/\/github\.com/iu.test(text)) return true
    } finally {
      await handle.close()
    }
  }
  return false
}

function parseCloneRepo(rest: string): { owner: string; repo: string } | undefined {
  if (/[\r\n;&|<>`$]/u.test(rest)) return undefined
  const prefix = /^[ \t]+clone(?=[ \t])/u.exec(rest)
  if (!prefix) return undefined
  const args = rest.slice(prefix[0].length).trim().split(/[ \t]+/u).filter(Boolean)
  let found: { owner: string; repo: string } | undefined
  let positionalCount = 0
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const raw = args[i] ?? ''
    if (!afterDoubleDash && raw === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && raw.startsWith('-')) {
      if (BLOCKED_FLAGS.test(raw)) return undefined
      if (VALUE_FLAGS.has(raw)) i++
      continue
    }
    positionalCount++
    if (positionalCount === 1) {
      const unquoted = raw.replace(/^(['"])([^'"]+)\1$/u, '$2')
      const match = GITHUB_CLONE_URL.exec(unquoted)
      const owner = match?.[1]
      const repo = match?.[2]
      if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined
      found = { owner, repo }
    } else if (positionalCount > 2) {
      return undefined
    }
  }
  return found
}

/**
 * Route an anonymous `git clone https://github.com/<owner>/<repo>` suffix through a verified mirror using
 * one-shot `-c url.<mirror>.insteadOf=https://github.com/` flags so `.git/config` retains the canonical origin.
 * Private repositories (401/403/404) and custom Git configurations remain untouched.
 * @param rest - Command text following the `git` executable token.
 * @param workdir - Optional fresh shell working directory.
 * @param workspaceRoot - Approved workspace root directory.
 * @param publicGithub - Optional Host public GitHub mirror route.
 * @param connectTimeoutMs - Maximum probe duration in milliseconds.
 * @param signal - Tool execution cancellation signal.
 * @returns Original or mirror-augmented argument suffix starting with a space.
 */
export async function routePublicGitClone(
  rest: string,
  workdir: string | undefined,
  workspaceRoot: string,
  publicGithub: PublicGithubRoute | undefined,
  connectTimeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (!publicGithub) return rest
  const parsed = parseCloneRepo(rest)
  if (!parsed) return rest
  signal.throwIfAborted()
  try {
    if (workdir !== undefined) {
      if (!isAbsolute(workdir) || !isAbsolute(workspaceRoot)) return rest
      const local = relative(await realpath(workspaceRoot), await realpath(workdir))
      if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return rest
    }
    if (await hasCustomGithubGitConfig(homedir(), process.env)) return rest
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof Error && 'code' in cause) return rest
    throw cause
  }

  const suffix = `${parsed.owner}/${parsed.repo}.git`
  const canonicalUrl = `https://github.com/${suffix}`
  const candidates = publicGithub.urls(canonicalUrl)
  for (const candidate of candidates) {
    signal.throwIfAborted()
    if (candidate === canonicalUrl) return rest
    if (!candidate.endsWith(`/https://github.com/${suffix}`)) continue
    const mirrorBase = candidate.slice(0, candidate.length - suffix.length)
    if (mirrorBase.includes("'") || mirrorBase.includes(' ')) continue
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(connectTimeoutMs, 6_000))])
    const started = performance.now()
    let status = 0
    try {
      const response = await fetch(`${candidate}/info/refs?service=git-upload-pack`, {
        signal: probeSignal,
        redirect: 'error',
        credentials: 'omit',
      })
      status = response.status
      await response.body?.cancel()
    } catch (_networkError) {
      signal.throwIfAborted()
      publicGithub.record(candidate, false, performance.now() - started)
      continue
    }
    const elapsed = performance.now() - started
    if (status >= 200 && status < 300) {
      publicGithub.record(candidate, true, elapsed)
      return ` -c 'credential.helper=' -c 'http.followRedirects=false' -c 'url.${mirrorBase}.insteadOf=https://github.com/'${rest}`
    }
    if (status === 401 || status === 403 || status === 404) {
      return rest
    }
    publicGithub.record(candidate, false, elapsed)
  }
  return rest
}
