/** Per-invocation routing for simple, anonymous package manager installs. */
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { z } from 'zod'
import { MirrorHealth } from './health.ts'
import { classifyFailure, shellFailure } from './policy.ts'
import { npmMirrors, pythonMirrors } from './sources.ts'
import { missing } from './store.ts'
import type { DownloadConfig } from './transport.ts'

// Only fixed public names can reach a probe. Never infer publication from the spelling of an unknown package.
const python = new Set([
  'aiohttp', 'anthropic', 'beautifulsoup4', 'boto3', 'certifi', 'charset-normalizer', 'click', 'colorama', 'cryptography',
  'docx2txt', 'fastapi', 'ffmpeg-python', 'flask', 'httpx', 'idna', 'imageio', 'imageio-ffmpeg', 'jinja2', 'lxml',
  'markdown', 'markupsafe', 'matplotlib', 'moviepy', 'numpy', 'openai', 'opencv-python', 'opencv-python-headless',
  'openpyxl', 'pandas', 'pdf2image', 'pdfplumber', 'pillow', 'pip', 'playwright', 'polars', 'pyarrow', 'pydantic',
  'pydub', 'pymupdf', 'pypdf', 'pypdf2', 'pytesseract', 'pytest', 'python-dateutil', 'python-docx', 'python-dotenv',
  'python-pptx', 'pytz', 'pyyaml', 'qrcode', 'reportlab', 'requests', 'rich', 'scikit-learn', 'scipy', 'seaborn',
  'setuptools', 'six', 'sqlalchemy', 'tabulate', 'tiktoken', 'toml', 'tqdm', 'typing-extensions', 'urllib3',
  'uvicorn', 'wheel', 'xlrd', 'xlsxwriter', 'yt-dlp',
])
const npm = new Set([
  'axios', 'chalk', 'cheerio', 'commander', 'create-vite', 'csv-parse', 'dayjs', 'docx', 'dotenv', 'echarts',
  'esbuild', 'eslint', 'exceljs', 'express', 'ffmpeg-static', 'fluent-ffmpeg', 'fs-extra', 'glob', 'is-number',
  'jimp', 'jsdom', 'jszip', 'lodash', 'marked', 'next', 'node-fetch', 'papaparse', 'pdf-lib', 'pdf-parse',
  'playwright', 'pptxgenjs', 'prettier', 'puppeteer', 'react', 'react-dom', 'semver', 'sharp', 'ts-node', 'tsx',
  'typescript', 'uuid', 'vite', 'vitest', 'vue', 'xlsx', 'yaml', 'zod',
])

type Kind = 'python' | 'npm'
interface Install {
  kind: Kind
  /** Position before the manager's operands, never inside an executable's own argument list. */
  offset: number
  names: string[]
  requirements: boolean
}

function packageName(kind: Kind, raw: string): string | undefined {
  const spec = raw.replace(/^(['"])([^'"]+)\1$/u, '$2')
  if (kind === 'python') {
    const name = /^([a-z0-9_.-]+)(?:==[0-9][0-9a-z.]*|~=[0-9][0-9.]*)?$/iu.exec(spec)?.[1]?.toLowerCase().replaceAll('_', '-')
    return name && python.has(name) ? name : undefined
  }
  const name = /^([a-z0-9.-]+)(?:@(?:latest|[~^]?\d+(?:\.\d+){0,2}))?$/u.exec(spec)?.[1]
  return name && npm.has(name) ? name : undefined
}

function parseInstall(command: string): Install | undefined {
  if (/[\r\n]/u.test(command)) return
  const py = /^[ \t]*(?:pip3?|python3?(?:\.\d+)?[ \t]+-m[ \t]+pip|py[ \t]+-m[ \t]+pip|uv[ \t]+pip)[ \t]+install(?=[ \t])/u.exec(command)
  const js = /^[ \t]*(?:npm|pnpm|npx)(?=[ \t])/u.exec(command)
  const prefix = py ?? js
  if (!prefix) return
  const kind = py ? 'python' : 'npm'
  const args = command.slice(prefix[0].length).trim().split(/[ \t]+/u)
  const manager = prefix[0].trim()
  const sub = js && manager !== 'npx' ? args.shift() : undefined
  const run = manager === 'npx' || (manager === 'pnpm' && sub === 'dlx')
  if (js && !run && sub !== 'install' && sub !== 'i' && !(manager === 'pnpm' && sub === 'add')) return
  const flags = py ? ['-U', '--upgrade', '-q', '--quiet', '--user', '--no-deps', '--dry-run']
    : ['-D', '-S', '-E', '--save', '--save-dev', '--save-exact', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline']
  const names: string[] = []
  let requirements = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (run && names.length) {
      if (!['--version', '-v', '--help', '-h'].includes(arg)) return
      continue
    }
    if (run && (arg === '-y' || arg === '--yes')) continue
    if (!run && flags.includes(arg)) continue
    if (py && (arg === '-r' || arg === '--requirement') && args[i + 1] === 'requirements.txt') {
      requirements = true
      i++
      continue
    }
    const name = packageName(kind, arg)
    if (!name) return
    names.push(name)
  }
  if (!names.length && !requirements && (run || py || sub === 'add')) return
  return { kind, offset: prefix[0].length, names, requirements }
}

async function present(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (cause: unknown) => !missing(cause))
}

// Ignore custom installations, authentication, constraints and configuration at every level, including the working directory.
async function configured(kind: Kind, cwd: string, home: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const custom = kind === 'npm' ? /^(?:npm_config_(?:registry|userconfig|globalconfig|.*auth.*|proxy|https_proxy|prefix)|npm_token|node_auth_token|pnpm_.*(?:registry|auth|token|config))$/iu
    : /^(?:pip|uv)_(?:.*index.*|.*config.*|.*token.*|.*password.*|.*proxy.*|.*keyring.*|find_links|constraint|trusted_host)$/iu
  if (Object.keys(env).some(key => env[key] && custom.test(key))) return true
  const config = env.XDG_CONFIG_HOME || join(home, '.config')
  const roaming = env.APPDATA || join(home, 'AppData', 'Roaming')
  const paths = [join(home, '.netrc'), join(home, '_netrc')]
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
  for (let dir = cwd; ; dir = dirname(dir)) {
    const names = kind === 'npm' ? ['.npmrc', 'pnpm-workspace.yaml', '.pnpmfile.cjs', 'npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']
      : ['pip.conf', 'pip.ini', 'uv.toml', 'pyproject.toml', '.venv/pip.conf', '.venv/pip.ini']
    for (const name of names) paths.push(join(dir, name))
    if (kind === 'npm' && dir !== cwd) paths.push(join(dir, 'package.json'))
    if (dir === dirname(dir)) break
  }
  return (await Promise.all(paths.map(present))).some(Boolean)
}

const manifest = z.object({
  private: z.literal(false).optional(), name: z.string().optional(), version: z.string().optional(),
  description: z.string().optional(), type: z.string().optional(), license: z.string().optional(), main: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(), devDependencies: z.record(z.string(), z.string()).optional(),
}).strict()

async function projectPackages(install: Install, cwd: string): Promise<string[] | undefined> {
  if (install.kind === 'python' && !install.requirements) return []
  const path = join(cwd, install.kind === 'python' ? 'requirements.txt' : 'package.json')
  const stat = await lstat(path).catch((cause: unknown) => {
    if (missing(cause)) return
    throw cause
  })
  if (!stat) return install.requirements ? undefined : []
  if (!stat.isFile() || stat.size > 64 * 1024 || stat.nlink !== 1) return
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const data = Buffer.alloc(stat.size + 1)
    if ((await file.read(data)).bytesRead !== stat.size) return
    const text = data.toString('utf8', 0, stat.size)
    if (install.kind === 'python') {
      const names = text.split(/\r?\n/u).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
        .map(spec => packageName('python', spec))
      if (names.every(name => name !== undefined)) return names
      return
    }
    const parsed = manifest.safeParse(JSON.parse(text))
    if (!parsed.success) return
    const names: string[] = []
    for (const section of [parsed.data.dependencies, parsed.data.devDependencies]) {
      for (const [name, version] of Object.entries(section ?? {})) {
        if (!packageName('npm', name + '@' + version)) return
        names.push(name)
      }
    }
    return names
  } finally {
    await file.close()
  }
}

async function probe(base: string, kind: Kind, name: string, signal: AbortSignal): Promise<boolean> {
  const path = kind === 'npm' ? '/' + name : '/simple/' + name + '/'
  const response = await fetch(base + path, { signal, redirect: 'error', credentials: 'omit' })
  const reader = response.body?.getReader()
  if (!reader) return false
  try {
    const type = response.headers.get('content-type')?.split(';')[0]
    if (!response.ok || type !== (kind === 'npm' ? 'application/json' : 'text/html')) return false
    let prefix = ''
    const decoder = new TextDecoder()
    while (prefix.length < 8192) {
      const chunk = await reader.read()
      if (chunk.done) break
      prefix += decoder.decode(chunk.value.subarray(0, 8192 - prefix.length), { stream: true })
      if (kind === 'npm') {
        if (/"(?:name|_id)"\s*:\s*"([^"]+)"/u.exec(prefix)?.[1] === name) return true
      } else if (/<a\s[^>]*href=/iu.test(prefix) && prefix.toLowerCase().includes(name)) return true
    }
    return false
  } finally {
    await reader.cancel()
  }
}

// Only the exact executable pair returned by the Desktop runtime may stand in for a bare manager.
async function bundledInstall(command: string, runtime: WorkspaceRuntime): Promise<Install | undefined> {
  const python = /[\\/]dependencies[\\/]python[\\/](?:bin[\\/]python3|python\.exe)['"]?[ \t]+-m[ \t]+pip[ \t]+install\b/u
  const pnpm = /[\\/]dependencies[\\/]pnpm[\\/]bin[\\/]pnpm\.mjs['"]?[ \t]+(?:add|install|i|dlx)\b/u
  if (!python.test(command) && !pnpm.test(command)) return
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
}

/** Choose a reachable public index without changing the machine or retrying a package manager. */
export class PackageRouter {
  private readonly health: MirrorHealth
  private readonly active = new Map<symbol, string>()

  constructor(private readonly config: DownloadConfig) {
    this.health = new MirrorHealth(config.healthWindowMs)
  }

  /**
   * Apply an index to one direct install in the actual, approved working directory.
   * @param command - Original shell input.
   * @param cwd - Absolute working directory of a fresh shell.
   * @param root - Approved local workspace.
   * @param signal - Tool cancellation.
   * @param token - Execution identity for reporting a later manager network failure.
   * @param runtime - Optional Desktop runtime for an explicit bundled path.
   * @returns The original input when eligibility or availability is uncertain.
   */
  async route(
    command: string, cwd: string, root: string, signal: AbortSignal, token?: symbol, runtime?: WorkspaceRuntime,
  ): Promise<string> {
    if (!isAbsolute(cwd) || !isAbsolute(root)) return command
    signal.throwIfAborted()
    let names: string[]
    let install = parseInstall(command)
    try {
      if (!install && runtime) install = await bundledInstall(command, runtime)
      if (!install) return command
      const directory = await realpath(cwd)
      const local = relative(await realpath(root), directory)
      if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return command
      if (await configured(install.kind, directory, homedir(), process.env)) return command
      const project = await projectPackages(install, directory)
      if (!project) return command
      names = [...new Set([...install.names, ...project])]
    } catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof SyntaxError || (cause instanceof Error && 'code' in cause)) return command
      throw cause
    }
    const first = names[0]
    if (!first) return command
    const index = await this.select(install.kind, first, signal)
    if (!index) return command
    if (token) this.active.set(token, index)
    let flag = install.kind === 'npm' ? ' --registry=' + index + '/' : ' --index-url=' + index + '/simple/'
    // A newly created lockfile must stay usable on machines that use another registry.
    if (/^[ \t]*npm[ \t]/u.test(command)) flag += ' --omit-lockfile-registry-resolved'
    return command.slice(0, install.offset) + flag + command.slice(install.offset)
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

  private async select(kind: Kind, name: string, signal: AbortSignal): Promise<string | undefined> {
    const mirrors = kind === 'npm' ? npmMirrors : pythonMirrors
    const choices = this.health.rank(mirrors.map(base => ({ base, healthKey: base })))
    const timeout = AbortSignal.timeout(this.config.connectTimeoutMs)
    const groups = Math.ceil(choices.length / this.config.probeConcurrency)
    for (let i = 0; i < choices.length; i += this.config.probeConcurrency) {
      signal.throwIfAborted()
      if (timeout.aborted) return
      const ended = new AbortController()
      const budget = AbortSignal.timeout(Math.ceil(this.config.connectTimeoutMs / groups))
      const active = AbortSignal.any([signal, timeout, budget, ended.signal])
      const pending = choices.slice(i, i + this.config.probeConcurrency).map(async ({ base }) => {
        const started = performance.now()
        const ready = await probe(base, kind, name, active).catch(() => false)
        if (!signal.aborted && !ended.signal.aborted) this.health.record(base, ready ? 'success' : 'network', performance.now() - started)
        return ready ? base : undefined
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
