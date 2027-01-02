/**
 * Environment preparation for interactive persistent terminals (`terminal-panel` and `tool-terminal`):
 * supplies verified managed tools (`git`, `ffmpeg`, `ffprobe`), fallback bundled Node/Python runtime `PATH` entries,
 * GitHub `insteadOf` mirror configuration, and non-intrusive domestic package/AI ecosystem defaults without modifying
 * user dot-files or existing project lockfiles.
 */

import { existsSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import type { EcosystemRouter } from './ecosystems.ts'
import type { PackageRouter } from './packages.ts'
import type { ToolStore } from './prepare.ts'
import type { ToolId } from './types.ts'

const UV_PYTHON_MIRROR = 'https://registry.npmmirror.com/-/binary/python-build-standalone'
const PLAYWRIGHT_MIRROR = 'https://registry.npmmirror.com/-/binary/playwright'
const PUPPETEER_MIRROR = 'https://registry.npmmirror.com/-/binary/chrome-for-testing'
const ELECTRON_MIRROR_URL = 'https://npmmirror.com/mirrors/electron/'
const PROJECT_NPM_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', '.npmrc']

function resolvePathKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') return key
  }
  return 'PATH'
}

function hasExistingNpmLockOrRc(cwd: string): boolean {
  if (!isAbsolute(cwd)) return false
  return PROJECT_NPM_LOCKFILES.some(file => existsSync(join(cwd, file)))
}

/** Dependencies used to assemble interactive terminal environment defaults. */
export interface TerminalEnvDeps {
  readonly store?: Pick<ToolStore, 'current' | 'launchEnvironment'> | undefined
  readonly publicGithub?: PublicGithubRoute | undefined
  readonly packages: PackageRouter
  readonly ecosystems: EcosystemRouter
  readonly runtime: () => WorkspaceRuntime | undefined
}

/**
 * Create the Host `localTerminalEnv` provider for interactive browser and Agent terminals.
 * @param deps - Managed tool store, package/ecosystem mirror routers, and bundled workspace runtime accessor.
 * @returns Async callback computing non-overriding environment defaults for one terminal spawn.
 */
export function createLocalTerminalEnv(
  deps: TerminalEnvDeps,
): (cwd: string, signal: AbortSignal) => Promise<Readonly<Record<string, string>>> {
  return async (cwd: string, signal: AbortSignal): Promise<Readonly<Record<string, string>>> => {
    const baseEnv = scrubbedParentEnv()
    const out: Record<string, string> = {}
    const prependedDirs: string[] = []
    const appendedDirs: string[] = []

    const [gitEnv, gitMirrorEnv, ecosystemEnv, pythonMirror, npmMirror] = await Promise.all([
      deps.publicGithub?.gitEnvironment(signal).catch(() => ({})) ?? Promise.resolve<Readonly<Record<string, string>>>({}),
      deps.publicGithub?.gitMirrorEnvironment?.(signal).catch(() => ({})) ?? Promise.resolve<Readonly<Record<string, string>>>({}),
      deps.ecosystems.terminalDefaults(cwd, signal, baseEnv).catch(() => ({})),
      deps.packages.selectRegistry('python', cwd, baseEnv, signal).catch(() => undefined),
      hasExistingNpmLockOrRc(cwd)
        ? Promise.resolve(undefined)
        : deps.packages.selectRegistry('npm', cwd, baseEnv, signal).catch(() => undefined),
    ])

    Object.assign(out, ecosystemEnv, gitEnv, gitMirrorEnv)

    if (deps.store) {
      const toolIds: readonly ToolId[] = ['git', 'ffmpeg', 'ffprobe']
      for (const id of toolIds) {
        const ready = await deps.store.current(id).catch(() => undefined)
        if (!ready || ready.origin !== 'managed') continue
        const dir = dirname(ready.exe)
        if (!prependedDirs.includes(dir)) prependedDirs.push(dir)
        if (id === 'git' && !out.GIT_EXEC_PATH) {
          const launch = await deps.store.launchEnvironment(ready.exe, signal).catch(() => ({}))
          for (const [key, val] of Object.entries(launch)) {
            if (typeof val === 'string' && out[key] === undefined) out[key] = val
          }
        }
      }
    }

    const runtimeService = deps.runtime()
    if (runtimeService) {
      const paths = await runtimeService.ensure().catch(() => undefined)
      if (paths) {
        for (const exe of [paths.node, paths.python]) {
          if (!exe) continue
          const dir = dirname(exe)
          if (!appendedDirs.includes(dir)) appendedDirs.push(dir)
        }
      }
    }

    if (pythonMirror) {
      if (!baseEnv.PIP_INDEX_URL) out.PIP_INDEX_URL = `${pythonMirror}/simple/`
      if (!baseEnv.UV_DEFAULT_INDEX) out.UV_DEFAULT_INDEX = `${pythonMirror}/simple/`
      if (!baseEnv.UV_PYTHON_INSTALL_MIRROR) out.UV_PYTHON_INSTALL_MIRROR = UV_PYTHON_MIRROR
    }
    if (npmMirror && !baseEnv.npm_config_registry && !baseEnv.NPM_CONFIG_REGISTRY) {
      out.npm_config_registry = `${npmMirror}/`
    }
    if (!baseEnv.PLAYWRIGHT_DOWNLOAD_HOST) out.PLAYWRIGHT_DOWNLOAD_HOST = PLAYWRIGHT_MIRROR
    if (!baseEnv.PUPPETEER_DOWNLOAD_BASE_URL) out.PUPPETEER_DOWNLOAD_BASE_URL = PUPPETEER_MIRROR
    if (!baseEnv.ELECTRON_MIRROR) out.ELECTRON_MIRROR = ELECTRON_MIRROR_URL

    if (prependedDirs.length > 0 || appendedDirs.length > 0) {
      const pathKey = resolvePathKey(baseEnv)
      const existingRaw = out[pathKey] ?? baseEnv[pathKey] ?? ''
      const existingParts = existingRaw.split(delimiter).filter(Boolean)
      const mergedParts = [
        ...prependedDirs.filter(dir => !existingParts.includes(dir)),
        ...existingParts,
        ...appendedDirs.filter(dir => !existingParts.includes(dir) && !prependedDirs.includes(dir)),
      ]
      out[pathKey] = mergedParts.join(delimiter)
    }

    return out
  }
}
