/** Per-invocation mirror routing for anonymous public GitHub Git operations and subprocess runners in local shells. */
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { readSmallRegularFile } from './packages.ts'

const GITHUB_CLONE_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u
const INLINE_GITHUB_REPO_URL = /(?:^|[ \t'"])https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/|[ \t'"]|$)/u
const ORIGIN_GITHUB_CONFIG = new RegExp(
  '\\[remote\\s+"origin"\\][\\s\\S]*?\\burl\\s*=\\s*["\']?https://github\\.com/([a-z0-9_.-]+)/([a-z0-9_.-]+?)(?:\\.git)?/?["\']?[ \\t]*(?:\\r?\\n|$)',
  'iu',
)
const TRAILING_REDIRECT = /[ \t]+(?:2>&1|[12]?>>?[ \t]*(?:\/dev\/null|'\/dev\/null'|"\/dev\/null"|\$null))[ \t]*$/iu
const SUBPROCESS_GIT_RUNNER = /^[ \t]*(?:npx|pnpx|pnpm[ \t]+dlx|bunx|uvx|node|python3?)(?=[ \t])/iu

const VALUE_FLAGS = new Set([
  '-b', '--branch', '-o', '--origin', '--depth', '--shallow-since', '--shallow-exclude',
  '-j', '--jobs', '--filter', '--separate-git-dir', '--server-option', '--bundle-uri',
])
const BLOCKED_FLAGS = /^(?:-c|--config(?:=|$)|--config-env(?:=|$)|-u|--upload-pack(?:=|$)|--reference(?:-if-able)?(?:=|$)|--dissociate$)/u
const READ_SUBCOMMANDS = new Set(['clone', 'ls-remote', 'fetch', 'pull', 'checkout', 'sparse-checkout', 'submodule'])

async function readBoundedRegularText(path: string): Promise<string | undefined> {
  return readSmallRegularFile(path, true)
}

async function hasCustomGithubGitConfig(home: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.GIT_CONFIG_GLOBAL || env.GIT_CONFIG_COUNT) return true
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config')
  for (const netrcPath of [join(home, '.netrc'), join(home, '_netrc')]) {
    const text = await readBoundedRegularText(netrcPath)
    if (text !== undefined && (text === '' || /\bgithub\.com\b/iu.test(text))) return true
  }
  for (const configPath of [join(home, '.gitconfig'), join(xdg, 'git', 'config')]) {
    const text = await readBoundedRegularText(configPath)
    if (text !== undefined && (text === '' || /insteadOf\s*=\s*["']?https?:\/\/github\.com/iu.test(text))) return true
  }
  return false
}

function validOwnerRepo(owner: string | undefined, repo: string | undefined): { owner: string; repo: string } | undefined {
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined
  return { owner, repo }
}

interface ParsedGitRead {
  readonly subcommand: string
  readonly repo?: { readonly owner: string; readonly repo: string }
  readonly repoDirOption?: string
}

function parseGitReadOperation(rest: string): ParsedGitRead | undefined {
  const withoutRedirect = rest.replace(TRAILING_REDIRECT, '')
  if (/[\r\n;&|<>`]/u.test(withoutRedirect) || /\$\(/u.test(withoutRedirect)) return undefined
  const tokens = withoutRedirect.trim().split(/[ \t]+/u).filter(Boolean)
  let index = 0
  let repoDirOption: string | undefined
  while (index < tokens.length) {
    const token = tokens[index] ?? ''
    if (token === '-C') {
      const dirArg = tokens[++index]
      if (!dirArg || dirArg.includes('$')) return undefined
      repoDirOption = dirArg.replace(/^(['"])([^'"]+)\1$/u, '$2')
      index++
      continue
    }
    if (token.startsWith('-')) return undefined
    break
  }
  const subcommand = tokens[index]
  if (!subcommand || !READ_SUBCOMMANDS.has(subcommand)) return undefined
  const args = tokens.slice(index + 1)

  if (subcommand === 'clone') {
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
        if (raw.includes('$')) return undefined
        const unquoted = raw.replace(/^(['"])([^'"]+)\1$/u, '$2')
        const match = GITHUB_CLONE_URL.exec(unquoted)
        found = validOwnerRepo(match?.[1], match?.[2])
        if (!found) return undefined
      } else if (positionalCount > 2) {
        return undefined
      }
    }
    if (!found) return undefined
    return { subcommand, repo: found, ...(repoDirOption === undefined ? {} : { repoDirOption }) }
  }

  let explicitRepo: { owner: string; repo: string } | undefined
  for (const raw of args) {
    if (BLOCKED_FLAGS.test(raw)) return undefined
    if (raw.startsWith('-') || raw.includes('$')) continue
    const unquoted = raw.replace(/^(['"])([^'"]+)\1$/u, '$2')
    if (/^(?:git@|ssh:\/\/|https?:\/\/[^/]*@)/iu.test(unquoted)) return undefined
    const match = GITHUB_CLONE_URL.exec(unquoted)
    const parsed = validOwnerRepo(match?.[1], match?.[2])
    if (parsed) {
      explicitRepo = parsed
      break
    }
  }
  return {
    subcommand,
    ...(explicitRepo === undefined ? {} : { repo: explicitRepo }),
    ...(repoDirOption === undefined ? {} : { repoDirOption }),
  }
}

async function resolveOriginGithubRepo(
  baseDir: string | undefined,
  repoDirOption: string | undefined,
): Promise<{ owner: string; repo: string } | undefined> {
  let startDir: string | undefined
  if (repoDirOption === undefined) {
    startDir = baseDir
  } else if (baseDir !== undefined) {
    startDir = resolve(baseDir, repoDirOption)
  } else if (isAbsolute(repoDirOption)) {
    startDir = repoDirOption
  }
  if (!startDir || !isAbsolute(startDir)) return undefined
  for (let current = startDir; ; current = dirname(current)) {
    const configText = await readBoundedRegularText(join(current, '.git', 'config'))
    if (configText !== undefined) {
      const match = ORIGIN_GITHUB_CONFIG.exec(configText)
      return validOwnerRepo(match?.[1], match?.[2])
    }
    if (current === dirname(current)) return undefined
  }
}

async function selectGithubMirrorBase(
  repo: { owner: string; repo: string },
  publicGithub: PublicGithubRoute,
  connectTimeoutMs: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const suffix = `${repo.owner}/${repo.repo}.git`
  const canonicalUrl = `https://github.com/${suffix}`
  const candidates = publicGithub.urls(canonicalUrl)
  for (const [index, candidate] of candidates.entries()) {
    signal.throwIfAborted()
    if (candidate === canonicalUrl) {
      if (index === candidates.length - 1) return undefined
      const directSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(connectTimeoutMs, 4_000))])
      const directStart = performance.now()
      try {
        const directRes = await fetch(`${canonicalUrl}/info/refs?service=git-upload-pack`, {
          signal: directSignal,
          redirect: 'error',
          credentials: 'omit',
        })
        await directRes.body?.cancel()
        const directElapsed = performance.now() - directStart
        if (directRes.status >= 200 && directRes.status < 300) {
          publicGithub.record(canonicalUrl, true, directElapsed)
          return undefined
        }
        if (directRes.status === 401 || directRes.status === 403 || directRes.status === 404) {
          return undefined
        }
        publicGithub.record(canonicalUrl, false, directElapsed)
      } catch (_directError) {
        signal.throwIfAborted()
        publicGithub.record(canonicalUrl, false, performance.now() - directStart)
      }
      continue
    }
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
      return mirrorBase
    }
    if (status === 401 || status === 404) {
      return undefined
    }
    publicGithub.record(candidate, false, elapsed)
  }
  return undefined
}

/**
 * Route an anonymous public GitHub Git read operation (`clone`, `ls-remote`, `fetch`, `pull`, `checkout`,
 * `sparse-checkout`, `submodule`) through a verified mirror using one-shot `-c url.<mirror>.insteadOf=https://github.com/`
 * flags so `.git/config` retains the canonical origin. Private repositories (401/404) and custom Git configurations remain untouched.
 * @param rest - Command text following the `git` executable token within one simple command segment.
 * @param workdir - Optional fresh shell working directory.
 * @param _workspaceRoot - Approved workspace root directory (unused; OS sandbox governs write targets).
 * @param publicGithub - Optional Host public GitHub mirror route.
 * @param connectTimeoutMs - Maximum probe duration in milliseconds.
 * @param signal - Tool execution cancellation signal.
 * @returns Original or mirror-augmented argument suffix starting with a space.
 */
export async function routePublicGitClone(
  rest: string,
  workdir: string | undefined,
  _workspaceRoot: string,
  publicGithub: PublicGithubRoute | undefined,
  connectTimeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (!publicGithub) return rest
  const parsed = parseGitReadOperation(rest)
  if (!parsed) return rest
  signal.throwIfAborted()
  let repo = parsed.repo
  try {
    if (await hasCustomGithubGitConfig(homedir(), process.env)) return rest
    if (!repo && parsed.subcommand !== 'clone' && parsed.subcommand !== 'ls-remote') {
      repo = await resolveOriginGithubRepo(workdir, parsed.repoDirOption)
    }
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof Error && 'code' in cause) return rest
    throw cause
  }
  if (!repo) return rest
  const mirrorBase = await selectGithubMirrorBase(repo, publicGithub, connectTimeoutMs, signal)
  if (!mirrorBase) return rest
  return ` -c 'credential.helper=' -c 'http.followRedirects=false' -c 'url.${mirrorBase}.insteadOf=https://github.com/'${rest}`
}

/**
 * Build one-shot Git mirror environment variables for a non-Git runner command (such as `npx skills add https://github.com/owner/repo`)
 * that spawns child `git` processes against an explicit anonymous public GitHub repository URL.
 * @param command - Shell command after package-manager routing.
 * @param shell - Local shell dialect (`'bash'` or `'pwsh'`).
 * @param publicGithub - Optional Host public GitHub mirror route.
 * @param connectTimeoutMs - Maximum probe duration in milliseconds.
 * @param signal - Tool execution cancellation signal.
 * @returns Shell-formatted environment variable prefix ending with a separator, or `''` when inapplicable.
 */
export async function routeSubprocessGithubGitEnv(
  command: string,
  shell: 'bash' | 'pwsh',
  publicGithub: PublicGithubRoute | undefined,
  connectTimeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (!publicGithub || /[\r\n]/u.test(command) || !SUBPROCESS_GIT_RUNNER.test(command)) return ''
  const match = INLINE_GITHUB_REPO_URL.exec(command)
  const repo = validOwnerRepo(match?.[1], match?.[2])
  if (!repo) return ''
  signal.throwIfAborted()
  try {
    if (await hasCustomGithubGitConfig(homedir(), process.env)) return ''
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof Error && 'code' in cause) return ''
    throw cause
  }
  const [mirrorBase, gitEnv] = await Promise.all([
    selectGithubMirrorBase(repo, publicGithub, connectTimeoutMs, signal),
    publicGithub.gitEnvironment(signal),
  ])
  if (!mirrorBase) return ''
  const vars: Record<string, string> = {
    ...gitEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'http.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: `url.${mirrorBase}.insteadOf`,
    GIT_CONFIG_VALUE_2: 'https://github.com/',
  }
  if (shell === 'pwsh') {
    return Object.entries(vars).map(([k, v]) => `$env:${k}='${v.replaceAll("'", "''")}'; `).join('')
  }
  return Object.entries(vars).map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}' `).join('')
}
