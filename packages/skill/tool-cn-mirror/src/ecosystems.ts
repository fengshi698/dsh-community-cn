/**
 * Per-invocation and terminal-default domestic mirror routing for AI and developer ecosystems:
 * Hugging Face (`hf-mirror.com`), Go modules (`goproxy.cn`), Rust Cargo & `rustup` (`rsproxy.cn` / Tsinghua),
 * and macOS Homebrew (Tsinghua / USTC). Respects user environment variables, credentials, and config files.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { MirrorHealth } from './health.ts'
import { readSmallRegularFileSync } from './packages.ts'
import type { DownloadConfig } from './transport.ts'

interface MirrorCandidate {
  readonly id: string
  readonly probeUrl: string
  readonly env: Readonly<Record<string, string>>
}

const HF_MIRRORS: readonly MirrorCandidate[] = [
  {
    id: 'hf-mirror',
    probeUrl: 'https://hf-mirror.com/',
    env: {
      HF_ENDPOINT: 'https://hf-mirror.com',
      HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
    },
  },
]

const GO_MIRRORS: readonly MirrorCandidate[] = [
  {
    id: 'goproxy-cn',
    probeUrl: 'https://goproxy.cn/golang.org/x/text/@v/list',
    env: { GOPROXY: 'https://goproxy.cn,https://mirrors.aliyun.com/goproxy/,direct' },
  },
  {
    id: 'goproxy-aliyun',
    probeUrl: 'https://mirrors.aliyun.com/goproxy/golang.org/x/text/@v/list',
    env: { GOPROXY: 'https://mirrors.aliyun.com/goproxy/,direct' },
  },
]

const CARGO_MIRRORS: readonly MirrorCandidate[] = [
  {
    id: 'rsproxy-sparse',
    probeUrl: 'https://rsproxy.cn/index/config.json',
    env: {
      CARGO_SOURCE_CRATES_IO_REPLACE_WITH: 'dsh-mirror',
      CARGO_SOURCE_DSH_MIRROR_REGISTRY: 'sparse+https://rsproxy.cn/index/',
    },
  },
  {
    id: 'tuna-crates-sparse',
    probeUrl: 'https://mirrors.tuna.tsinghua.edu.cn/crates.io-index/config.json',
    env: {
      CARGO_SOURCE_CRATES_IO_REPLACE_WITH: 'dsh-mirror',
      CARGO_SOURCE_DSH_MIRROR_REGISTRY: 'sparse+https://mirrors.tuna.tsinghua.edu.cn/crates.io-index/',
    },
  },
]

const RUSTUP_MIRRORS: readonly MirrorCandidate[] = [
  {
    id: 'rsproxy-rustup',
    probeUrl: 'https://rsproxy.cn/dist/channel-rust-stable.toml.sha256',
    env: {
      RUSTUP_DIST_SERVER: 'https://rsproxy.cn',
      RUSTUP_UPDATE_ROOT: 'https://rsproxy.cn/rustup',
    },
  },
  {
    id: 'tuna-rustup',
    probeUrl: 'https://mirrors.tuna.tsinghua.edu.cn/rustup/dist/channel-rust-stable.toml.sha256',
    env: {
      RUSTUP_DIST_SERVER: 'https://mirrors.tuna.tsinghua.edu.cn/rustup',
      RUSTUP_UPDATE_ROOT: 'https://mirrors.tuna.tsinghua.edu.cn/rustup/rustup',
    },
  },
]

const HOMEBREW_MIRRORS: readonly MirrorCandidate[] = [
  {
    id: 'tuna-homebrew',
    probeUrl: 'https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api/formula.jws.json',
    env: {
      HOMEBREW_API_DOMAIN: 'https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api',
      HOMEBREW_BOTTLE_DOMAIN: 'https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles',
    },
  },
  {
    id: 'ustc-homebrew',
    probeUrl: 'https://mirrors.ustc.edu.cn/homebrew-bottles/api/formula.jws.json',
    env: {
      HOMEBREW_API_DOMAIN: 'https://mirrors.ustc.edu.cn/homebrew-bottles/api',
      HOMEBREW_BOTTLE_DOMAIN: 'https://mirrors.ustc.edu.cn/homebrew-bottles',
    },
  },
]

const INLINE_ENV_ASSIGNMENT = /^(?:([A-Za-z_][A-Za-z0-9_]*)=[^\s]+[ \t]+)+/u
const HF_PYTHON_KEYWORDS = new RegExp(
  '\\b(?:huggingface_hub|hf_hub_download|snapshot_download|transformers|datasets|diffusers|sentence_transformers|faster_whisper|mlx_lm)\\b',
  'u',
)
const GO_SUBCOMMAND = /^go(?:\.exe)?[ \t]+(?:get|install|mod|build|run|test|generate|work|list)(?=[ \t]|$)/iu
const CARGO_SUBCOMMAND = /^cargo(?:\.exe)?[ \t]+(?:add|install|build|b|check|c|test|t|run|r|bench|update|fetch)(?=[ \t]|$)/iu
const RUSTUP_SUBCOMMAND = /^rustup(?:\.exe)?[ \t]+(?:install|update|toolchain|component|target|default|run|check|self)(?=[ \t]|$)/iu
const BREW_SUBCOMMAND = /^brew[ \t]+(?:install|upgrade|reinstall|fetch|update)(?=[ \t]|$)/u
const HF_CLI_COMMAND = /^(?:hf|huggingface-cli)(?:\.exe)?[ \t]+(?:download|scan-cache|env)(?=[ \t]|$)/iu
const PYTHON_COMMAND = /^(?:python3?|py|uv[ \t]+run)(?:\.exe)?[ \t]+/iu

function formatEnvVars(vars: Readonly<Record<string, string>>, shell: 'bash' | 'pwsh'): string {
  const entries = Object.entries(vars)
  if (entries.length === 0) return ''
  if (shell === 'pwsh') {
    return entries.map(([key, val]) => `$env:${key}='${val.replaceAll("'", "''")}'; `).join('')
  }
  return entries.map(([key, val]) => `${key}='${val.replaceAll("'", "'\\''")}' `).join('')
}

function stripInlineEnv(segment: string): { inlineKeys: ReadonlySet<string>; rest: string } {
  const trimmed = segment.trimStart()
  const keys = new Set<string>()
  const match = INLINE_ENV_ASSIGNMENT.exec(trimmed)
  if (!match) return { inlineKeys: keys, rest: trimmed }
  const prefix = match[0]
  for (const part of prefix.trim().split(/[ \t]+/u)) {
    const eq = part.indexOf('=')
    if (eq > 0) keys.add(part.slice(0, eq))
  }
  return { inlineKeys: keys, rest: trimmed.slice(prefix.length) }
}

function hasHfCustomConfig(env: NodeJS.ProcessEnv, inlineKeys: ReadonlySet<string>, commandText?: string): boolean {
  for (const key of ['HF_ENDPOINT', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HF_HUB_OFFLINE']) {
    if (env[key] || inlineKeys.has(key)) return true
  }
  if (commandText && /(?:^|[ \t])--token(?:=|[ \t])/u.test(commandText)) return true
  const home = homedir()
  const hfHome = env.HF_HOME || join(env.XDG_CACHE_HOME || join(home, '.cache'), 'huggingface')
  const tokenPaths = [env.HF_TOKEN_PATH, join(hfHome, 'token'), join(home, '.huggingface', 'token')].filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  )
  return tokenPaths.some(file => (readSmallRegularFileSync(file)?.trim() ?? '') !== '')
}

function hasGoCustomConfig(env: NodeJS.ProcessEnv, inlineKeys: ReadonlySet<string>): boolean {
  for (const key of ['GOPROXY', 'GOPRIVATE', 'GONOPROXY', 'GONOSUMDB']) {
    if (env[key] || inlineKeys.has(key)) return true
  }
  const home = homedir()
  const goEnvCandidates = [
    env.GOENV,
    join(home, 'Library', 'Application Support', 'go', 'env'),
    join(env.APPDATA || home, 'go', 'env'),
    join(env.XDG_CONFIG_HOME || join(home, '.config'), 'go', 'env'),
  ].filter((item): item is string => typeof item === 'string' && item.length > 0)
  return goEnvCandidates.some(file => /\bGO(?:PROXY|PRIVATE|NOPROXY)=/u.test(readSmallRegularFileSync(file) ?? ''))
}

function hasCargoCustomConfig(cwd: string | undefined, env: NodeJS.ProcessEnv, inlineKeys: ReadonlySet<string>): boolean {
  if (Object.keys(env).some(key => key.startsWith('CARGO_REGISTRIES_') || key.startsWith('CARGO_SOURCE_'))) return true
  if ([...inlineKeys].some(key => key.startsWith('CARGO_REGISTRIES_') || key.startsWith('CARGO_SOURCE_'))) return true
  const cargoHome = env.CARGO_HOME || join(homedir(), '.cargo')
  const files = [
    join(cargoHome, 'config.toml'),
    join(cargoHome, 'config'),
    join(cargoHome, 'credentials.toml'),
    join(cargoHome, 'credentials'),
  ]
  if (cwd && isAbsolute(cwd)) {
    files.push(join(cwd, '.cargo', 'config.toml'), join(cwd, '.cargo', 'config'))
  }
  return files.some(file => /\[(?:source|registries|registry)\b/u.test(readSmallRegularFileSync(file) ?? ''))
}

function hasRustupCustomConfig(env: NodeJS.ProcessEnv, inlineKeys: ReadonlySet<string>): boolean {
  return Boolean(
    env.RUSTUP_DIST_SERVER || env.RUSTUP_UPDATE_ROOT
    || inlineKeys.has('RUSTUP_DIST_SERVER') || inlineKeys.has('RUSTUP_UPDATE_ROOT'),
  )
}

function hasHomebrewCustomConfig(env: NodeJS.ProcessEnv, inlineKeys: ReadonlySet<string>): boolean {
  for (const key of ['HOMEBREW_API_DOMAIN', 'HOMEBREW_BOTTLE_DOMAIN', 'HOMEBREW_BREW_GIT_REMOTE', 'HOMEBREW_CORE_GIT_REMOTE']) {
    if (env[key] || inlineKeys.has(key)) return true
  }
  return false
}

/**
 * Health-tracked domestic mirror selector for Hugging Face, Go, Rust Cargo/rustup, and macOS Homebrew.
 */
export class EcosystemRouter {
  private readonly health: MirrorHealth
  private readonly cached = new Map<string, { env: Readonly<Record<string, string>> | undefined; expiresAt: number }>()

  /**
   * @param config - Download and health window configuration.
   * @param platform - Host OS platform (`darwin`, `win32`, `linux`).
   */
  constructor(
    private readonly config: Pick<DownloadConfig, 'connectTimeoutMs' | 'healthWindowMs'>,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.health = new MirrorHealth(config.healthWindowMs)
  }

  private async selectGroup(
    groupKey: string,
    candidates: readonly MirrorCandidate[],
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, string>> | undefined> {
    const now = Date.now()
    const hit = this.cached.get(groupKey)
    if (hit && hit.expiresAt > now) return hit.env
    const ranked = this.health.rank(candidates.map(candidate => ({ ...candidate, healthKey: candidate.id })))
    for (const candidate of ranked) {
      signal.throwIfAborted()
      const started = performance.now()
      const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(this.config.connectTimeoutMs, 4_000))])
      try {
        const response = await fetch(candidate.probeUrl, {
          method: 'GET',
          headers: { Range: 'bytes=0-63' },
          redirect: 'follow',
          credentials: 'omit',
          signal: attemptSignal,
        })
        await response.body?.cancel()
        if (response.status >= 200 && response.status < 400) {
          this.health.record(candidate.id, 'success', performance.now() - started, 64)
          this.cached.set(groupKey, { env: candidate.env, expiresAt: Date.now() + 60_000 })
          return candidate.env
        }
        this.health.record(candidate.id, 'network', performance.now() - started)
      } catch (_probeError) {
        signal.throwIfAborted()
        this.health.record(candidate.id, 'network', performance.now() - started)
      }
    }
    this.cached.set(groupKey, { env: undefined, expiresAt: Date.now() + 15_000 })
    return undefined
  }

  /**
   * Route a single simple shell command segment by prepending per-invocation mirror environment variables when safe.
   * @param segment - Single simple shell command segment.
   * @param shell - Target shell dialect (`bash` or `pwsh`).
   * @param cwd - Working directory of the segment when known.
   * @param signal - Cancellation signal.
   * @param env - Ambient process environment (defaults to `process.env`).
   * @returns Rewritten command segment with scoped mirror env prefix, or the original segment.
   */
  async routeSegment(
    segment: string,
    shell: 'bash' | 'pwsh',
    cwd: string | undefined,
    signal: AbortSignal,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<string> {
    if (/[\r\n;&|<>`$]/u.test(segment)) return segment
    const { inlineKeys, rest } = stripInlineEnv(segment)
    let selected: Readonly<Record<string, string>> | undefined
    if (HF_CLI_COMMAND.test(rest) || (PYTHON_COMMAND.test(rest) && HF_PYTHON_KEYWORDS.test(rest))) {
      if (hasHfCustomConfig(env, inlineKeys, rest)) return segment
      selected = await this.selectGroup('hf', HF_MIRRORS, signal)
    } else if (GO_SUBCOMMAND.test(rest)) {
      if (hasGoCustomConfig(env, inlineKeys)) return segment
      selected = await this.selectGroup('go', GO_MIRRORS, signal)
    } else if (CARGO_SUBCOMMAND.test(rest)) {
      if (/--(?:token|index|registry)(?:=|[ \t])/u.test(rest) || hasCargoCustomConfig(cwd, env, inlineKeys)) return segment
      selected = await this.selectGroup('cargo', CARGO_MIRRORS, signal)
    } else if (RUSTUP_SUBCOMMAND.test(rest)) {
      if (hasRustupCustomConfig(env, inlineKeys)) return segment
      selected = await this.selectGroup('rustup', RUSTUP_MIRRORS, signal)
    } else if (this.platform === 'darwin' && BREW_SUBCOMMAND.test(rest)) {
      if (hasHomebrewCustomConfig(env, inlineKeys)) return segment
      selected = await this.selectGroup('homebrew', HOMEBREW_MIRRORS, signal)
    }
    if (!selected) return segment
    const lead = /^[ \t]*/u.exec(segment)?.[0] ?? ''
    return lead + formatEnvVars(selected, shell) + segment.slice(lead.length)
  }

  /**
   * Compute safe non-intrusive domestic ecosystem environment defaults for an interactive persistent terminal.
   * Only sets variables that are not already configured in the user's environment or config/auth files.
   * @param cwd - Initial terminal working directory.
   * @param signal - Terminal allocation cancellation signal.
   * @param env - Ambient process environment.
   * @returns Environment variables safe to merge as terminal defaults.
   */
  async terminalDefaults(
    cwd: string,
    signal: AbortSignal,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Record<string, string>> {
    const emptyInline = new Set<string>()
    const tasks: Promise<Readonly<Record<string, string>> | undefined>[] = []
    if (!hasHfCustomConfig(env, emptyInline)) tasks.push(this.selectGroup('hf', HF_MIRRORS, signal))
    if (!hasGoCustomConfig(env, emptyInline)) tasks.push(this.selectGroup('go', GO_MIRRORS, signal))
    if (!hasCargoCustomConfig(cwd, env, emptyInline)) tasks.push(this.selectGroup('cargo', CARGO_MIRRORS, signal))
    if (!hasRustupCustomConfig(env, emptyInline)) tasks.push(this.selectGroup('rustup', RUSTUP_MIRRORS, signal))
    if (this.platform === 'darwin' && !hasHomebrewCustomConfig(env, emptyInline) && existsSync('/opt/homebrew/bin/brew')) {
      tasks.push(this.selectGroup('homebrew', HOMEBREW_MIRRORS, signal))
    }
    const groups = await Promise.all(tasks)
    const merged: Record<string, string> = {}
    for (const group of groups) {
      if (group) Object.assign(merged, group)
    }
    return merged
  }
}
