/** Per-invocation routing for simple, anonymous package manager and runtime binary installs. */
import { closeSync, constants, lstatSync, openSync, readSync } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { z } from 'zod'
import { MirrorHealth } from './health.ts'
import { classifyFailure, shellFailure } from './policy.ts'
import { npmMirrors, pythonMirrors } from './sources.ts'
import { missing } from './store.ts'
import type { DownloadConfig } from './transport.ts'

/** Supported package ecosystem for registry probing and configuration detection. */
export type PackageKind = 'python' | 'npm'

type FlagStyle = 'pip-index' | 'uv-default-index' | 'uv-python-mirror' | 'npm-registry' | 'pnpm-registry' | 'pnpm-dlx-registry' | 'npx-registry' | 'binary-only'

interface Install {
  kind: PackageKind
  flagStyle: FlagStyle
  /** Position before the manager's operands, never inside an executable's own argument list. */
  offset: number
  names: string[]
  requirements?: string
  pyproject: boolean
  /** True when the invocation executes or installs standalone tools without mutating a local project lockfile. */
  standalone: boolean
}

const UV_PYTHON_MIRROR = 'https://registry.npmmirror.com/-/binary/python-build-standalone'
const PLAYWRIGHT_MIRROR = 'https://registry.npmmirror.com/-/binary/playwright'
const PUPPETEER_MIRROR = 'https://registry.npmmirror.com/-/binary/chrome-for-testing'
const ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
const SHARP_MIRROR = 'https://registry.npmmirror.com/-/binary/sharp-libvips'
const NODE_DIST_MIRROR = 'https://npmmirror.com/mirrors/node'

const PYTHON_SPEC = /^([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?:\[[a-z0-9,._-]+\])?(?:(?:==|~=|!=|<=|>=|<|>)[0-9a-z.*+!_,-]+)?$/iu
const NPM_SPEC = /^((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)(?:@[a-z0-9^~>=<.*|-][a-z0-9^~>=<.*|+_-]*)?$/u

/**
 * Synchronously read a bounded UTF-8 regular file (up to 64 KiB), returning `undefined` when missing, non-regular,
 * oversized, or unreadable.
 * @param path - Absolute path to inspect.
 * @returns Decoded UTF-8 contents, or `undefined`.
 */
export function readSmallRegularFileSync(path: string): string | undefined {
  let fd: number | undefined
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 65_536) return undefined
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    fd = openSync(path, flags)
    const buffer = Buffer.alloc(info.size)
    const bytes = readSync(fd, buffer, 0, info.size, 0)
    return buffer.subarray(0, bytes).toString('utf8')
  } catch (_unreadable) {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch (_closeIgnored) { /* fd already closed */ }
    }
  }
}

/**
 * Parse a single public package specifier into its canonical package name, rejecting paths, URLs, and flags.
 * @param kind - Target package ecosystem.
 * @param raw - Raw command-line operand or dependency entry.
 * @returns Canonical package name, or undefined when the operand is not a plain package specifier.
 */
export function packageName(kind: PackageKind, raw: string): string | undefined {
  const spec = raw.replace(/^(['"])([^'"]+)\1$/u, '$2').trim()
  if (!spec || /^[-./\\~]/u.test(spec) || /(?::|\/\/|\\|\.\.)/u.test(spec)) return undefined
  if (kind === 'python') {
    const matched = PYTHON_SPEC.exec(spec)?.[1]
    return matched ? matched.toLowerCase().replace(/[-_.]+/gu, '-') : undefined
  }
  return NPM_SPEC.exec(spec)?.[1]
}

/**
 * Return domestic binary download mirror environment variables for packages that fetch post-install binaries.
 * Existing user variables and proxy configurations always take precedence.
 * @param names - Canonical package names involved in the command, or `'all'` for generic MCP runners.
 * @param env - Ambient and caller-provided environment variables.
 * @returns Unset mirror environment variables to apply to the single child invocation.
 */
export function binaryMirrorEnv(names: readonly string[] | 'all', env: NodeJS.ProcessEnv): Record<string, string> {
  if (env.HTTP_PROXY || env.HTTPS_PROXY || env.ALL_PROXY || env.http_proxy || env.https_proxy || env.all_proxy) return {}
  const all = names === 'all'
  const has = (predicate: (name: string) => boolean): boolean => all || names.some(predicate)
  const out: Record<string, string> = {}
  if (!env.PLAYWRIGHT_DOWNLOAD_HOST && has(n => n === 'playwright' || n.startsWith('@playwright/'))) {
    out.PLAYWRIGHT_DOWNLOAD_HOST = PLAYWRIGHT_MIRROR
  }
  if (!env.PUPPETEER_DOWNLOAD_BASE_URL && has(n => n === 'puppeteer' || n === 'puppeteer-core' || n.startsWith('@puppeteer/'))) {
    out.PUPPETEER_DOWNLOAD_BASE_URL = PUPPETEER_MIRROR
  }
  if (!env.ELECTRON_MIRROR && has(n => n === 'electron' || n.startsWith('@electron/'))) {
    out.ELECTRON_MIRROR = ELECTRON_MIRROR
  }
  if (!env.SHARP_DIST_BASE_URL && has(n => n === 'sharp')) {
    out.SHARP_DIST_BASE_URL = SHARP_MIRROR
  }
  if (all && !env.npm_config_disturl) {
    out.npm_config_disturl = NODE_DIST_MIRROR
  }
  return out
}

const CUSTOM_INDEX_FLAG = new RegExp(
  '^--(?:registry|config\\.registry|userconfig|globalconfig|index|default-index|index-url|extra-index-url|find-links)(?:=|$)',
  'u',
)
const PLAYWRIGHT_INSTALL = new RegExp(
  '^[ \\t]*(?:playwright|(?:python3?(?:\\.\\d+)?|py)[ \\t]+-m[ \\t]+playwright|uv[ \\t]+run[ \\t]+playwright)[ \\t]+install(?=[ \\t]|$)',
  'u',
)
const CUSTOM_NPM_ENV = new RegExp(
  '^(?:npm_config_(?:registry|userconfig|globalconfig|.*auth.*|proxy|https_proxy|prefix)|npm_token|node_auth_token|pnpm_.*(?:registry|auth|token|config))$',
  'iu',
)

function parseRunnerArgs(
  kind: PackageKind, args: readonly string[], pkgFlags: readonly string[], boolFlags: readonly string[],
): string[] | undefined {
  const names: string[] = []
  let sawOperand = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (!arg) continue
    if (CUSTOM_INDEX_FLAG.test(arg)) {
      return undefined
    }
    if (arg === '-i' && !sawOperand) return undefined
    if (!sawOperand) {
      if (boolFlags.includes(arg)) continue
      const eqFlag = pkgFlags.find(flag => flag.startsWith('--') && arg.startsWith(flag + '='))
      if (eqFlag !== undefined) {
        const parsed = packageName(kind, arg.slice(eqFlag.length + 1))
        if (!parsed) return undefined
        names.push(parsed)
        continue
      }
      if (pkgFlags.includes(arg)) {
        const next = args[++i]
        const parsed = next === undefined ? undefined : packageName(kind, next)
        if (!parsed) return undefined
        names.push(parsed)
        continue
      }
      if (arg.startsWith('-')) return undefined
      sawOperand = true
      if (names.length === 0) {
        const parsed = packageName(kind, arg)
        if (!parsed) return undefined
        names.push(parsed)
      }
      continue
    }
  }
  return names.length > 0 ? names : undefined
}

function parseUv(command: string): Install | undefined {
  const pyInstall = /^[ \t]*uv[ \t]+python[ \t]+install(?=[ \t]|$)/u.exec(command)
  if (pyInstall) {
    const rest = command.slice(pyInstall[0].length).trim()
    const tokens = rest ? rest.split(/[ \t]+/u) : []
    for (const token of tokens) {
      if (token.startsWith('--mirror') || token.includes('://')) return undefined
    }
    return { kind: 'python', flagStyle: 'uv-python-mirror', offset: pyInstall[0].length, names: [], pyproject: false, standalone: true }
  }
  const uvx = /^[ \t]*(?:uvx|uv[ \t]+tool[ \t]+run)(?=[ \t])/u.exec(command)
  if (uvx) {
    const args = command.slice(uvx[0].length).trim().split(/[ \t]+/u)
    const names = parseRunnerArgs('python', args, ['--from', '--with'], ['-q', '--quiet', '--isolated', '--no-cache'])
    if (!names) return undefined
    return { kind: 'python', flagStyle: 'uv-default-index', offset: uvx[0].length, names, pyproject: false, standalone: true }
  }
  const uvToolInstall = /^[ \t]*uv[ \t]+tool[ \t]+install(?=[ \t])/u.exec(command)
  if (uvToolInstall) {
    const args = command.slice(uvToolInstall[0].length).trim().split(/[ \t]+/u)
    const names = parseRunnerArgs('python', args, ['--with'], ['-U', '--upgrade', '--force', '-q', '--quiet'])
    if (!names) return undefined
    return { kind: 'python', flagStyle: 'uv-default-index', offset: uvToolInstall[0].length, names, pyproject: false, standalone: true }
  }
  const uvAdd = /^[ \t]*uv[ \t]+add(?=[ \t])/u.exec(command)
  if (uvAdd) {
    const args = command.slice(uvAdd[0].length).trim().split(/[ \t]+/u)
    const allowed = ['--dev', '-d', '--no-sync', '--frozen', '--locked', '-q', '--quiet', '--upgrade', '-U']
    const names: string[] = []
    for (const arg of args) {
      if (allowed.includes(arg)) continue
      const parsed = packageName('python', arg)
      if (!parsed) return undefined
      names.push(parsed)
    }
    if (names.length === 0) return undefined
    return { kind: 'python', flagStyle: 'uv-default-index', offset: uvAdd[0].length, names, pyproject: false, standalone: false }
  }
  const uvSync = /^[ \t]*uv[ \t]+sync(?=[ \t]|$)/u.exec(command)
  if (uvSync) {
    const rest = command.slice(uvSync[0].length).trim()
    const args = rest ? rest.split(/[ \t]+/u) : []
    const allowed = ['--frozen', '--locked', '--no-dev', '--dev', '--all-extras', '--no-install-project', '-q', '--quiet']
    if (!args.every(arg => allowed.includes(arg))) return undefined
    return { kind: 'python', flagStyle: 'uv-default-index', offset: uvSync[0].length, names: [], pyproject: true, standalone: false }
  }
  const uvRun = /^[ \t]*uv[ \t]+run(?=[ \t])/u.exec(command)
  if (uvRun) {
    const args = command.slice(uvRun[0].length).trim().split(/[ \t]+/u)
    const names: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? ''
      if (/^--(?:index|default-index|index-url|extra-index-url|find-links)(?:=|$)/u.test(arg) || arg === '-i') return undefined
      if (['-q', '--quiet', '--isolated', '--no-project', '--frozen', '--locked'].includes(arg)) continue
      if (arg.startsWith('--with=')) {
        const parsed = packageName('python', arg.slice('--with='.length))
        if (!parsed) return undefined
        names.push(parsed)
        continue
      }
      if (arg === '--with') {
        const next = args[++i]
        const parsed = next === undefined ? undefined : packageName('python', next)
        if (!parsed) return undefined
        names.push(parsed)
        continue
      }
      if (arg.startsWith('-')) return undefined
      break
    }
    if (names.length === 0) return undefined
    return { kind: 'python', flagStyle: 'uv-default-index', offset: uvRun[0].length, names, pyproject: false, standalone: true }
  }
  return undefined
}

const VENV_PREFIX = '(?:(?:\\.[\\\\/])?\\.?venv[\\\\/](?:bin|Scripts)[\\\\/])?'
const PYTHON_PIP_INSTALL = new RegExp(
  `^[ \\t]*(?:${VENV_PREFIX}pip3?(?:\\.exe)?|(?:${VENV_PREFIX}python3?(?:\\.\\d+)?(?:\\.exe)?|py)[ \\t]+-m[ \\t]+pip|uv[ \\t]+pip)[ \\t]+install(?=[ \\t])`,
  'u',
)
const SAFE_REQUIREMENTS_FILE = /^(?!\.\.[\\/])(?!.*[\\/]\.\.(?:[\\/]|$))[\w./\\-]+$/u

function hasUnquotedShellOperators(command: string): boolean {
  if (/[\r\n]/u.test(command)) return true
  const stripped = command.replace(/'[^']*'|"(?:[^"`$\\])*"/gu, 'Q')
  return /[;&|<>`$"']/u.test(stripped)
}

function parseInstall(command: string): Install | undefined {
  if (hasUnquotedShellOperators(command)) return undefined
  if (PLAYWRIGHT_INSTALL.test(command)) {
    return { kind: 'npm', flagStyle: 'binary-only', offset: 0, names: ['playwright'], pyproject: false, standalone: true }
  }
  if (/^[ \t]*puppeteer[ \t]+browsers[ \t]+install(?=[ \t]|$)/u.test(command)) {
    return { kind: 'npm', flagStyle: 'binary-only', offset: 0, names: ['puppeteer'], pyproject: false, standalone: true }
  }
  const py = PYTHON_PIP_INSTALL.exec(command)
  if (!py) {
    const uv = parseUv(command)
    if (uv) return uv
  }
  const js = py ? null : /^[ \t]*(?:npm|pnpm|npx|pnpx|bunx)(?=[ \t])/u.exec(command)
  const prefix = py ?? js
  if (!prefix) return undefined
  const kind: PackageKind = py ? 'python' : 'npm'
  const rest = command.slice(prefix[0].length).trim()
  const args = rest ? rest.split(/[ \t]+/u) : []
  const manager = prefix[0].trim()
  const isDirectRunner = manager === 'npx' || manager === 'pnpx' || manager === 'bunx'
  const sub = js && !isDirectRunner ? args.shift() : undefined
  const isDlx = manager === 'pnpm' && sub === 'dlx'
  const isNpmExec = manager === 'npm' && (sub === 'exec' || sub === 'x')
  const run = isDirectRunner || isDlx || isNpmExec
  if (js && !run && sub !== 'install' && sub !== 'i' && !(manager === 'pnpm' && sub === 'add')) return undefined
  if (run) {
    const names = parseRunnerArgs('npm', args, ['-p', '--package'], ['-y', '--yes', '-q', '--quiet', '-s', '--silent'])
    if (!names) return undefined
    const flagStyle: FlagStyle = isDlx ? 'pnpm-dlx-registry' : 'npx-registry'
    return { kind: 'npm', flagStyle, offset: prefix[0].length, names, pyproject: false, standalone: true }
  }
  const pyFlags = [
    '-U', '--upgrade', '-q', '--quiet', '--user', '--no-deps', '--dry-run', '--pre',
    '--no-cache-dir', '--no-cache', '--break-system-packages', '--prefer-binary',
    '--compile', '--no-compile', '--no-build-isolation', '--isolated', '-v', '--verbose',
  ]
  const jsFlags = [
    '-D', '-S', '-E', '-g', '--global', '--save', '--save-dev', '--save-exact', '--save-optional', '--no-save',
    '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--prefer-online',
    '--legacy-peer-deps', '--force', '--no-optional', '--prod', '--production',
    '--frozen-lockfile', '--no-frozen-lockfile',
  ]
  const flags = py ? pyFlags : jsFlags
  const names: string[] = []
  let requirements: string | undefined
  let isGlobal = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (flags.includes(arg)) {
      if (!py && (arg === '-g' || arg === '--global')) isGlobal = true
      continue
    }
    if (py && (arg === '-r' || arg === '--requirement')) {
      const reqFile = (args[++i] ?? '').replace(/^(['"])([^'"]+)\1$/u, '$2')
      if (!reqFile || isAbsolute(reqFile) || !SAFE_REQUIREMENTS_FILE.test(reqFile)) return undefined
      requirements = reqFile
      continue
    }
    const name = packageName(kind, arg)
    if (!name) return undefined
    names.push(name)
  }
  if (!names.length && requirements === undefined && (py || sub === 'add' || isGlobal)) return undefined
  const jsStyle: FlagStyle = manager === 'npm' ? 'npm-registry' : 'pnpm-registry'
  const flagStyle: FlagStyle = py ? 'pip-index' : jsStyle
  return {
    kind,
    flagStyle,
    offset: prefix[0].length,
    names,
    ...(requirements === undefined ? {} : { requirements }),
    pyproject: false,
    standalone: isGlobal,
  }
}

async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (cause: unknown) => !missing(cause))
}

/**
 * Read a bounded regular file (`<= 64 KiB`) without following symlinks.
 * @param path - Absolute file path to inspect.
 * @param allowHardLinks - Whether regular files with `nlink > 1` are accepted.
 * @returns UTF-8 contents, `undefined` when missing, or `''` when oversized or irregular.
 */
export async function readSmallRegularFile(path: string, allowHardLinks = false): Promise<string | undefined> {
  const stat = await lstat(path).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > 64 * 1024 || (!allowHardLinks && stat.nlink !== 1)) return ''
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const data = Buffer.alloc(stat.size + 1)
    if ((await file.read(data)).bytesRead !== stat.size) return ''
    return data.toString('utf8', 0, stat.size)
  } finally {
    await file.close()
  }
}

async function pyprojectHasCustomIndex(path: string): Promise<boolean> {
  const text = await readSmallRegularFile(path)
  if (text === undefined) return false
  if (text === '') return true
  return /\b(?:index-url|extra-index-url|default-index|find-links)\b|\[\[\s*tool\.(?:uv|poetry)\.(?:index|source)\s*\]\]/iu.test(text)
}

async function netrcHasRegistryAuth(path: string, kind: PackageKind): Promise<boolean> {
  const text = await readSmallRegularFile(path)
  if (text === undefined) return false
  if (text === '') return true
  return kind === 'npm'
    ? /\b(?:npmjs\.org|yarnpkg\.com|npmmirror\.com|npm|registry)\b/iu.test(text)
    : /\b(?:pypi\.org|pythonhosted\.org|pypi|python)\b/iu.test(text)
}

/**
 * Check whether user, environment, or project configuration already customizes package indexes or authentication.
 * @param kind - Ecosystem being checked.
 * @param cwd - Working directory of the command.
 * @param home - Current user's home directory.
 * @param env - Process environment variables.
 * @param includeProjectLock - Whether existing Node project lockfiles and workspace manifests count as pre-configured.
 * @returns True when custom configuration is present and mirror injection must stand down.
 */
export async function configured(
  kind: PackageKind, cwd: string, home: string, env: NodeJS.ProcessEnv, includeProjectLock = true,
): Promise<boolean> {
  const custom = kind === 'npm'
    ? CUSTOM_NPM_ENV
    : /^(?:pip|uv)_(?:.*index.*|.*config.*|.*token.*|.*password.*|.*proxy.*|.*keyring.*|find_links|constraint|trusted_host)$/iu
  if (Object.keys(env).some(key => env[key] && custom.test(key))) return true
  const config = env.XDG_CONFIG_HOME || join(home, '.config')
  const roaming = env.APPDATA || join(home, 'AppData', 'Roaming')
  const netrcPaths = [join(home, '.netrc'), join(home, '_netrc')]
  const paths: string[] = []
  const pyprojects: string[] = []
  if (kind === 'npm') {
    paths.push(join(home, '.npmrc'), join(config, 'pnpm', 'rc'), join(config, 'pnpm', 'config.yaml'),
      join(home, 'Library', 'Preferences', 'pnpm', 'config.yaml'), join(roaming, 'pnpm', 'config.yaml'),
      join(roaming, 'npm', 'etc', 'npmrc'), '/etc/npmrc', '/usr/local/etc/npmrc', '/opt/homebrew/etc/npmrc')
  } else {
    paths.push(join(home, '.pip', 'pip.conf'), join(config, 'pip', 'pip.conf'), join(home, 'Library', 'Application Support', 'pip', 'pip.conf'),
      join(config, 'uv', 'uv.toml'), join(roaming, 'pip', 'pip.ini'), join(roaming, 'uv', 'uv.toml'),
      join(env.PROGRAMDATA || 'C:/ProgramData', 'pip', 'pip.ini'), '/etc/pip.conf', '/etc/xdg/pip/pip.conf', '/etc/uv/uv.toml')
    if (env.VIRTUAL_ENV) paths.push(join(env.VIRTUAL_ENV, 'pip.conf'), join(env.VIRTUAL_ENV, 'pip.ini'))
  }
  const npmProjectFiles = includeProjectLock
    ? ['.npmrc', 'pnpm-workspace.yaml', '.pnpmfile.cjs', 'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']
    : ['.npmrc']
  for (let dir = cwd; ; dir = dirname(dir)) {
    const names = kind === 'npm'
      ? npmProjectFiles
      : ['pip.conf', 'pip.ini', 'uv.toml', '.venv/pip.conf', '.venv/pip.ini']
    for (const name of names) paths.push(join(dir, name))
    if (kind === 'python') pyprojects.push(join(dir, 'pyproject.toml'))
    if (kind === 'npm' && includeProjectLock && dir !== cwd) paths.push(join(dir, 'package.json'))
    if (dir === dirname(dir)) break
  }
  const [hasNetrcAuth, hasConfigFile, hasCustomPyproject] = await Promise.all([
    Promise.all(netrcPaths.map(path => netrcHasRegistryAuth(path, kind))).then(results => results.some(Boolean)),
    Promise.all(paths.map(present)).then(results => results.some(Boolean)),
    Promise.all(pyprojects.map(pyprojectHasCustomIndex)).then(results => results.some(Boolean)),
  ])
  return hasNetrcAuth || hasConfigFile || hasCustomPyproject
}

const manifest = z.object({
  private: z.boolean().optional(), name: z.string().optional(), version: z.string().optional(),
  description: z.string().optional(), type: z.string().optional(), license: z.string().optional(), main: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(), devDependencies: z.record(z.string(), z.string()).optional(),
}).loose()

function parsePyprojectDependencies(text: string): string[] | undefined {
  const block = /\bdependencies\s*=\s*\[([\s\S]*?)\]/u.exec(text)?.[1]
  if (block === undefined) return []
  const names: string[] = []
  for (const item of block.matchAll(/(['"])([^'"]+)\1/gu)) {
    const raw = (item[2] ?? '').split(';')[0]?.trim().split(/\s+/u)[0] ?? ''
    const parsed = packageName('python', raw)
    if (!parsed) return undefined
    names.push(parsed)
  }
  return names
}

async function projectPackages(install: Install, cwd: string | undefined): Promise<string[] | undefined> {
  if (install.standalone) return []
  if (cwd === undefined) {
    if (install.pyproject || install.requirements !== undefined || (install.kind === 'npm' && install.names.length === 0)) {
      return undefined
    }
    return []
  }
  if (install.pyproject) {
    const text = await readSmallRegularFile(join(cwd, 'pyproject.toml'))
    if (!text) return undefined
    return parsePyprojectDependencies(text)
  }
  if (install.kind === 'python' && install.requirements === undefined) return []
  const path = join(cwd, install.kind === 'python' ? (install.requirements as string) : 'package.json')
  const text = await readSmallRegularFile(path)
  if (text === undefined) return install.requirements !== undefined ? undefined : []
  if (text === '') return undefined
  if (install.kind === 'python') {
    const names = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
      .map(spec => packageName('python', spec))
    return names.every(name => name !== undefined) ? names : undefined
  }
  const parsed = manifest.safeParse(JSON.parse(text))
  if (!parsed.success) return undefined
  const names: string[] = []
  for (const section of [parsed.data.dependencies, parsed.data.devDependencies]) {
    for (const [name, version] of Object.entries(section ?? {})) {
      if (!packageName('npm', name + '@' + version)) return undefined
      names.push(name)
    }
  }
  return names
}

type ProbeOutcome = 'ok' | 'not-found' | 'failed'

async function probe(base: string, kind: PackageKind, name: string | undefined, signal: AbortSignal): Promise<ProbeOutcome> {
  if (name === undefined) {
    const pingPath = kind === 'npm' ? '/-/ping' : '/simple/'
    const response = await fetch(base + pingPath, { signal, redirect: 'error', credentials: 'omit' })
    await response.body?.cancel()
    return response.ok ? 'ok' : 'failed'
  }
  const path = kind === 'npm' ? '/' + name : '/simple/' + name + '/'
  const response = await fetch(base + path, { signal, redirect: 'error', credentials: 'omit' })
  if (response.status === 404) {
    await response.body?.cancel()
    return 'not-found'
  }
  const reader = response.body?.getReader()
  if (!reader) return 'failed'
  try {
    const type = response.headers.get('content-type')?.split(';')[0]?.trim()
    if (!response.ok || type !== (kind === 'npm' ? 'application/json' : 'text/html')) return 'failed'
    let prefix = ''
    const decoder = new TextDecoder()
    const underscoreName = name.replaceAll('-', '_')
    while (prefix.length < 8192) {
      const chunk = await reader.read()
      if (chunk.done) break
      prefix += decoder.decode(chunk.value.subarray(0, 8192 - prefix.length), { stream: true })
      if (kind === 'npm') {
        if (/"(?:name|_id)"\s*:\s*"([^"]+)"/u.exec(prefix)?.[1] === name) return 'ok'
      } else {
        const lower = prefix.toLowerCase()
        if (/<a\s[^>]*href=/iu.test(prefix) && (lower.includes(name) || lower.includes(underscoreName))) return 'ok'
      }
    }
    return 'failed'
  } finally {
    await reader.cancel()
  }
}

async function probeEndpoint(url: string, signal: AbortSignal): Promise<boolean> {
  const response = await fetch(url, { method: 'HEAD', signal, redirect: 'follow', credentials: 'omit' }).catch(() => undefined)
  if (!response) return false
  await response.body?.cancel()
  return response.ok
}

// Only the exact executable pair returned by the Desktop runtime may stand in for a bare manager.
async function bundledInstall(command: string, runtime: WorkspaceRuntime): Promise<Install | undefined> {
  const python = /[\\/]dependencies[\\/]python[\\/](?:bin[\\/]python3|python\.exe)['"]?[ \t]+-m[ \t]+(?:pip|playwright)[ \t]+install\b/u
  const pnpm = /[\\/]dependencies[\\/]pnpm[\\/]bin[\\/]pnpm\.mjs['"]?[ \t]+(?:add|install|i|dlx)\b/u
  if (!python.test(command) && !pnpm.test(command)) return undefined
  const paths = await runtime.ensure()
  const literals = (value: string) => [value, "'" + value + "'", '"' + value + '"']
  const commands = literals(paths.python).map(path => ({ path, alias: 'python' }))
  if (paths.node && paths.pnpm) {
    for (const node of literals(paths.node)) {
      for (const script of literals(paths.pnpm)) commands.push({ path: node + ' ' + script, alias: 'pnpm' })
    }
  }
  for (const { path, alias } of commands) {
    const prefix = command.startsWith('& ') ? '& ' + path : path
    if (!command.startsWith(prefix + ' ')) continue
    const install = parseInstall(alias + command.slice(prefix.length))
    if (install) return { ...install, offset: install.offset + prefix.length - alias.length }
  }
  return undefined
}

function formatEnvPrefix(vars: Record<string, string>, shell: 'bash' | 'pwsh' | undefined): string {
  const entries = Object.entries(vars)
  if (!shell || entries.length === 0) return ''
  if (shell === 'pwsh') {
    return entries.map(([k, v]) => `$env:${k}='${v.replaceAll("'", "''")}'; `).join('')
  }
  return entries.map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}' `).join('')
}

/** Choose a reachable public index without changing the machine or retrying a package manager. */
export class PackageRouter {
  private readonly health: MirrorHealth
  private readonly active = new Map<symbol, string>()

  constructor(private readonly config: DownloadConfig) {
    this.health = new MirrorHealth(config.healthWindowMs)
  }

  /**
   * Select a verified public registry base URL for an external process such as a local stdio MCP server.
   * Returns undefined when user or workspace configuration already customizes registries or credentials,
   * or when a named package is not published on any mirror.
   * @param kind - Target package ecosystem.
   * @param cwd - Working directory to inspect for project configuration.
   * @param env - Effective environment variables for the child process.
   * @param signal - Cancellation signal.
   * @param packageHint - Optional public package name to verify on the mirror.
   * @returns Selected mirror base URL without a trailing slash, or undefined.
   */
  async selectRegistry(
    kind: PackageKind, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, packageHint?: string,
  ): Promise<string | undefined> {
    signal.throwIfAborted()
    try {
      const dir = isAbsolute(cwd) ? await realpath(cwd).catch(() => cwd) : cwd
      if (await configured(kind, dir, homedir(), env, false)) return undefined
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof Error && 'code' in cause) return undefined
      throw cause
    }
    return this.select(kind, packageHint, signal)
  }

  /**
   * Apply an index to one direct install in the actual working directory.
   * @param command - Original shell input.
   * @param cwd - Optional absolute working directory of a fresh shell (omitted for persistent shells).
   * @param root - Approved local workspace.
   * @param signal - Tool cancellation.
   * @param token - Execution identity for reporting a later manager network failure.
   * @param runtime - Optional Desktop runtime for an explicit bundled path.
   * @param shell - Optional fresh shell dialect for binary download mirror prefixes.
   * @returns The original input when eligibility or availability is uncertain.
   */
  async route(
    command: string, cwd: string | undefined, root: string, signal: AbortSignal, token?: symbol, runtime?: WorkspaceRuntime,
    shell?: 'bash' | 'pwsh',
  ): Promise<string> {
    if ((cwd !== undefined && !isAbsolute(cwd)) || !isAbsolute(root)) return command
    signal.throwIfAborted()
    let names: string[]
    let install = parseInstall(command)
    try {
      if (!install && runtime) install = await bundledInstall(command, runtime)
      if (!install) return command
      const resolvedCwd = cwd === undefined ? undefined : await realpath(cwd)
      const configDir = resolvedCwd ?? await realpath(root).catch(() => root)
      if (install.flagStyle === 'binary-only') {
        const binVars = binaryMirrorEnv(install.names, process.env)
        const targetUrl = Object.values(binVars)[0]
        if (!shell || !targetUrl) return command
        const active = AbortSignal.any([signal, AbortSignal.timeout(this.config.connectTimeoutMs)])
        if (!(await probeEndpoint(targetUrl + '/', active))) return command
        return formatEnvPrefix(binVars, shell) + command
      }
      if (install.flagStyle === 'uv-python-mirror') {
        if (process.env.UV_PYTHON_INSTALL_MIRROR || await configured('python', configDir, homedir(), process.env, false)) return command
        const active = AbortSignal.any([signal, AbortSignal.timeout(this.config.connectTimeoutMs)])
        if (!(await probeEndpoint(UV_PYTHON_MIRROR + '/', active))) return command
        return command.slice(0, install.offset) + ' --mirror=' + UV_PYTHON_MIRROR + command.slice(install.offset)
      }
      const checkProjectLock = !install.standalone && resolvedCwd !== undefined
      if (await configured(install.kind, configDir, homedir(), process.env, checkProjectLock)) return command
      const project = await projectPackages(install, resolvedCwd)
      if (!project) return command
      names = [...new Set([...install.names, ...project])]
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof SyntaxError || (cause instanceof Error && 'code' in cause)) return command
      throw cause
    }
    const first = names[0]
    if (!first && !install.pyproject) return command
    const index = await this.select(install.kind, first, signal)
    if (!index) return command
    if (token) this.active.set(token, index)
    const flag = this.flagFor(install.flagStyle, index)
    const prefix = formatEnvPrefix(binaryMirrorEnv(names, process.env), shell)
    return prefix + command.slice(0, install.offset) + flag + command.slice(install.offset)
  }

  private flagFor(style: FlagStyle, index: string): string {
    switch (style) {
      case 'npm-registry':
        return ' --registry=' + index + '/ --omit-lockfile-registry-resolved'
      case 'pnpm-registry':
      case 'npx-registry':
        return ' --registry=' + index + '/'
      case 'pnpm-dlx-registry':
        return ' --config.registry=' + index + '/'
      case 'uv-default-index':
        return ' --default-index=' + index + '/simple/'
      default:
        return ' --index-url=' + index + '/simple/'
    }
  }

  /**
   * Demote an index after a network failure without replaying any part of the install.
   * @param token - Settled tool execution.
   * @param result - Original shell result, absent on a cancelled call or tool exception.
   */
  finish(token: symbol, result?: unknown): void {
    const index = this.active.get(token)
    if (!index) return
    this.active.delete(token)
    const failure = shellFailure(result)
    if (failure && classifyFailure(failure.output) === 'network') this.health.record(index, 'network', 0)
  }

  private async select(kind: PackageKind, name: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    const mirrors = kind === 'npm' ? npmMirrors : pythonMirrors
    const choices = this.health.rank(mirrors.map(base => ({ base, healthKey: base })))
    const timeout = AbortSignal.timeout(this.config.connectTimeoutMs)
    const concurrency = Math.min(2, this.config.probeConcurrency)
    const groups = Math.ceil(choices.length / concurrency)
    for (let i = 0; i < choices.length; i += concurrency) {
      signal.throwIfAborted()
      if (timeout.aborted) return undefined
      const ended = new AbortController()
      const budget = AbortSignal.timeout(Math.ceil(this.config.connectTimeoutMs / groups))
      const active = AbortSignal.any([signal, timeout, budget, ended.signal])
      const pending = choices.slice(i, i + concurrency).map(async ({ base }) => {
        const started = performance.now()
        const outcome = await probe(base, kind, name, active).catch((): ProbeOutcome => 'failed')
        if (!signal.aborted && !ended.signal.aborted && outcome !== 'not-found') {
          this.health.record(base, outcome === 'ok' ? 'success' : 'network', performance.now() - started)
        }
        return outcome === 'ok' ? base : undefined
      })
      const winner = Promise.withResolvers<string>()
      const settled = Promise.all(pending.map(async (attempt) => {
        const base = await attempt
        if (base) winner.resolve(base)
      }))
      const selected = await Promise.race([winner.promise, settled.then(() => undefined)])
      ended.abort()
      await settled
      signal.throwIfAborted()
      if (selected) return selected
    }
    return undefined
  }
}
