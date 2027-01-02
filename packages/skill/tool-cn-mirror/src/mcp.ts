/** Bundled runtime fallback and public package mirror preparation for local stdio MCP servers. */
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, extname, join } from 'node:path'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import type { StdioMcpLaunch, StdioMcpLaunchInput } from '@deepseek-ai/dsh-tools'
import { binaryMirrorEnv, packageName, type PackageKind, type PackageRouter } from './packages.ts'

const UV_PYTHON_MIRROR = 'https://registry.npmmirror.com/-/binary/python-build-standalone'
const NPM_RUNNERS = new Set(['npx', 'pnpx', 'pnpm', 'npm', 'bunx', 'bun', 'yarn'])
const PYTHON_RUNNERS = new Set(['uvx', 'uv', 'pip', 'pip3', 'pipx', 'python', 'python3'])
const BUNDLED_CANDIDATES = new Set(['npx', 'pnpx', 'pnpm', 'node', 'python', 'python3', 'pip', 'pip3'])

function bareCommandName(command: string): string | undefined {
  if (!command || command.includes('/') || command.includes('\\')) return undefined
  return basename(command).toLowerCase().replace(/\.(?:cmd|exe|bat|com|cjs|mjs)$/u, '')
}

function commandKind(command: string): string {
  return basename(command).toLowerCase().replace(/\.(?:cmd|exe|bat|com|cjs|mjs)$/u, '')
}

function pathKey(env: Record<string, string>): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') return key
  }
  return 'PATH'
}

async function existsOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  const rawPath = env.PATH ?? env.Path ?? ''
  if (!rawPath) return false
  const dirs = rawPath.split(delimiter).filter(Boolean)
  const hasExt = extname(command) !== ''
  const rawExts = platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const exts = platform === 'win32' && hasExt ? ['', ...rawExts] : rawExts
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, command + ext)
      const mode = platform === 'win32' ? constants.F_OK : constants.X_OK
      const ok = await access(candidate, mode).then(() => true, () => false)
      if (ok) return true
    }
  }
  return false
}

function translateNpxArgsForPnpmDlx(args: readonly string[]): string[] {
  const out: string[] = []
  let sawOperand = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (!sawOperand) {
      if (arg === '-y' || arg === '--yes' || arg === '-q' || arg === '--quiet') continue
      if (arg === '-p' || arg === '--package') {
        const next = args[++i]
        if (next !== undefined) out.push(`--package=${next}`)
        continue
      }
      if (arg.startsWith('--package=')) {
        out.push(arg)
        continue
      }
      if (!arg.startsWith('-')) sawOperand = true
    }
    out.push(arg)
  }
  return out
}

function extractMcpPackageHint(kind: PackageKind, runner: string, args: readonly string[]): string | undefined {
  let start = 0
  if (runner === 'pnpm' && args[0] === 'dlx') start = 1
  if (runner === 'npm' && (args[0] === 'exec' || args[0] === 'x')) start = 1
  if (runner === 'uv' && args[0] === 'tool' && (args[1] === 'run' || args[1] === 'install')) start = 2
  for (let i = start; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (!arg) continue
    if (kind === 'npm') {
      if (arg === '-y' || arg === '--yes' || arg === '-q' || arg === '--quiet') continue
      if (arg === '-p' || arg === '--package') return args[i + 1] ? packageName('npm', args[i + 1] ?? '') : undefined
      if (arg.startsWith('--package=')) return packageName('npm', arg.slice('--package='.length))
      if (arg.startsWith('-')) continue
      return packageName('npm', arg)
    }
    if (arg === '-q' || arg === '--quiet' || arg === '--isolated' || arg === '--no-cache') continue
    if (arg === '--from' || arg === '--with') return args[i + 1] ? packageName('python', args[i + 1] ?? '') : undefined
    if (arg.startsWith('--from=')) return packageName('python', arg.slice('--from='.length))
    if (arg.startsWith('--with=')) return packageName('python', arg.slice('--with='.length))
    if (arg.startsWith('-')) continue
    if (runner === 'python' || runner === 'python3') return undefined
    return packageName('python', arg)
  }
  return undefined
}

/**
 * Create a `stdioMcpLaunch` resolver that supplies bundled Node/pnpm/Python fallbacks when system executables
 * are absent and injects verified domestic package and binary mirrors when the user has no custom configuration.
 * @param packages - Shared package router with mirror health state.
 * @param runtime - Lazy getter for the Desktop bundled workspace runtime.
 * @param platform - Target OS platform (defaults to `process.platform`).
 * @returns Asynchronous launch resolver for `ctx.provide('stdioMcpLaunch', ...)`.
 */
export function createStdioMcpLauncher(
  packages: PackageRouter,
  runtime: () => WorkspaceRuntime | undefined,
  platform: NodeJS.Platform = process.platform,
): (launch: StdioMcpLaunchInput, signal: AbortSignal) => Promise<StdioMcpLaunch> {
  return async (launch, signal) => {
    signal.throwIfAborted()
    const parentEnv = scrubbedParentEnv()
    const effectiveEnv: NodeJS.ProcessEnv = { ...parentEnv, ...launch.env }
    let command = launch.command
    let args = [...launch.args]
    const env: Record<string, string> = { ...launch.env }

    const bare = bareCommandName(command)
    let runner = commandKind(command)
    if (bare !== undefined && BUNDLED_CANDIDATES.has(bare)) {
      const onPath = await existsOnPath(command, effectiveEnv, platform)
      signal.throwIfAborted()
      if (!onPath) {
        const bundled = await runtime()?.ensure().catch(() => undefined)
        signal.throwIfAborted()
        if (bundled !== undefined) {
          const extraDirs = [bundled.node ? dirname(bundled.node) : '', dirname(bundled.python)].filter(Boolean)
          if (extraDirs.length > 0) {
            const key = pathKey(env)
            const currentPath = effectiveEnv.PATH ?? effectiveEnv.Path ?? ''
            env[key] = currentPath ? `${currentPath}${delimiter}${extraDirs.join(delimiter)}` : extraDirs.join(delimiter)
          }
          if ((bare === 'npx' || bare === 'pnpx') && bundled.node && bundled.pnpm) {
            command = bundled.node
            args = [bundled.pnpm, 'dlx', ...translateNpxArgsForPnpmDlx(args)]
            runner = 'pnpm'
          } else if (bare === 'pnpm' && bundled.node && bundled.pnpm) {
            command = bundled.node
            args = [bundled.pnpm, ...args]
            runner = 'pnpm'
          } else if (bare === 'node' && bundled.node) {
            command = bundled.node
          } else if (bare === 'python' || bare === 'python3') {
            command = bundled.python
          } else if (bare === 'pip' || bare === 'pip3') {
            command = bundled.python
            args = ['-m', 'pip', ...args]
          }
        }
      }
    }

    const cwd = launch.cwd || homedir()
    if (NPM_RUNNERS.has(runner)) {
      const hint = extractMcpPackageHint('npm', runner, runner === 'pnpm' && args[0]?.endsWith('pnpm.mjs') ? args.slice(1) : args)
      const registry = await packages.selectRegistry('npm', cwd, effectiveEnv, signal, hint)
      if (registry !== undefined && !effectiveEnv.npm_config_registry) {
        env.npm_config_registry = `${registry}/`
      }
      for (const [k, v] of Object.entries(binaryMirrorEnv('all', effectiveEnv))) {
        if (env[k] === undefined) env[k] = v
      }
    } else if (PYTHON_RUNNERS.has(runner)) {
      const hint = extractMcpPackageHint('python', runner, args)
      const registry = await packages.selectRegistry('python', cwd, effectiveEnv, signal, hint)
      if (registry !== undefined) {
        if (!effectiveEnv.PIP_INDEX_URL) env.PIP_INDEX_URL = `${registry}/simple/`
        if (!effectiveEnv.UV_DEFAULT_INDEX) env.UV_DEFAULT_INDEX = `${registry}/simple/`
      }
      if ((runner === 'uv' || runner === 'uvx') && !effectiveEnv.UV_PYTHON_INSTALL_MIRROR) {
        env.UV_PYTHON_INSTALL_MIRROR = UV_PYTHON_MIRROR
      }
      for (const [k, v] of Object.entries(binaryMirrorEnv('all', effectiveEnv))) {
        if (env[k] === undefined) env[k] = v
      }
    } else if (runner === 'node' || runner === 'electron') {
      for (const [k, v] of Object.entries(binaryMirrorEnv('all', effectiveEnv))) {
        if (env[k] === undefined) env[k] = v
      }
    }

    return { command, args, env }
  }
}
