/** Public GitHub mirror routing, managed Git environment injection, and private/broken-mirror fallback in PluginManager. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext, type PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Hmr from '@deepseek-ai/dsh-hmr'
import { expect, it, onTestFinished, vi } from 'vitest'
import PluginManager from '../src/index.ts'
import * as githubConnection from '../src/github-connection.ts'
import * as gitTransport from '../src/git-transport.ts'
import * as operations from '../src/operations.ts'

const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const DIRECT_REPO = 'https://github.com/acme/dsh-demo.git'
const MIRROR_REPO = 'https://gh-proxy.com/' + DIRECT_REPO

async function createManager(publicGithub: PublicGithubRoute) {
  const temp = mkdtempSync(join(tmpdir(), 'dsh-pm-github-mirror-'))
  let owner: Context | undefined
  onTestFinished(async () => { await owner?.fiber.dispose(); rmSync(temp, { recursive: true, force: true }) })
  const home = await realpath(temp)
  const dir = join(home, 'profiles', 'desktop')
  const anchor = join(home, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: 'installation', dependencies: {} }))
  initProfile(dir, ['core'])
  const coreDir = join(dir, 'node_modules', 'core')
  mkdirSync(coreDir, { recursive: true })
  writeFileSync(join(coreDir, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(coreDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'manager', name: 'cordis:manager', config: {} }] }]))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const overlayPath = join(home, 'overlay.patch.yml')
  writeFileSync(overlayPath, '[]\n')
  const profile: ProfileContext = {
    name: 'desktop',
    startedBundles: loadProfileDirectory('desktop', dir, anchor).layers.map(layer => layer.packageName),
    dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: anchor, cwd: home, home,
    overlayPaths: [overlayPath], telemetryDisabledEnv: undefined,
  }
  const ctx = await boot('desktop', join(dir, 'cordis.yml'), readProfilePatches('desktop', profile), (inner) => {
    owner = inner
    inner.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
    inner.provide('publicGithub', publicGithub)
    inner.provide('profileContext', profile)
    inner.loader.builtins.manager = PluginManager
  })
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  await ctx.hmr.runExclusive(async () => {})
  const registry = vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue('https://registry.npmmirror.com/')
  const transport = vi.spyOn(gitTransport, 'chooseGitTransport').mockImplementation(async spec => spec.spec)
  onTestFinished(() => { registry.mockRestore(); transport.mockRestore() })
  return { ctx, dir, manager: ctx.pluginManager }
}

function writeInstalledBundle(dir: string, name: string, recordedSpec: string, version = '1.0.0') {
  const pkgDir = join(dir, 'node_modules', name)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name, version, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(pkgDir, 'cordis.patch.yml'), JSON.stringify([{ insert: [] }]))
  const manifest = readProfileManifest('desktop', dir)
  manifest.dependencies = { ...manifest.dependencies, [name]: recordedSpec }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
}

it('installs public GitHub plugins through the mirror with managed Git env and canonical display source', async () => {
  const recorded: [string, boolean][] = []
  const route: PublicGithubRoute = {
    urls: url => url === DIRECT_REPO ? [MIRROR_REPO, DIRECT_REPO] : [url],
    record: (candidate, ok) => { recorded.push([candidate, ok]) },
    gitEnvironment: async () => ({ GIT_EXEC_PATH: '/managed/git', PATH: `/managed/git:${process.env.PATH ?? ''}` }),
  }
  const { dir, manager } = await createManager(route)
  const checkGit = vi.spyOn(githubConnection, 'checkGitConnection').mockResolvedValue(undefined)
  const pnpmCalls: { args: readonly string[]; env: Readonly<Record<string, string>> | undefined }[] = []
  const runPnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, args, opts) => {
    pnpmCalls.push({ args, env: opts.env })
    writeInstalledBundle(dir, 'dsh-demo', args[1] as string)
    return { exitCode: 0, output: 'Done', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { checkGit.mockRestore(); runPnpm.mockRestore() })

  const result = await manager.installBundle(`github:acme/dsh-demo#${COMMIT}`, { enabled: false })
  expect(result.application).not.toBe('failed')
  expect(checkGit).toHaveBeenCalledOnce()
  expect(checkGit.mock.calls[0]?.[0]).toMatchObject({ spec: MIRROR_REPO })
  expect(checkGit.mock.calls[0]?.[2]?.env?.GIT_EXEC_PATH).toBe('/managed/git')
  expect(pnpmCalls).toHaveLength(1)
  expect(pnpmCalls[0]?.args).toContain(`git+${MIRROR_REPO}#${COMMIT}`)
  expect(pnpmCalls[0]?.args).toContain('--config.git-shallow-hosts=gh-proxy.com')
  expect(pnpmCalls[0]?.env?.GIT_EXEC_PATH).toBe('/managed/git')
  expect(recorded).toEqual([[MIRROR_REPO, true], [MIRROR_REPO, true]])

  const listed = (await manager.listBundles()).find(item => item.name === 'dsh-demo')
  expect(listed?.source).toBe(`git+${DIRECT_REPO}#${COMMIT}`)
  expect(listed?.update).toBe('git')

  const duplicate = await manager.installBundle(`github:acme/dsh-demo#${COMMIT}`, { enabled: false })
  expect(duplicate.error?.code).toBe('already-installed')
})

it('falls back to direct GitHub when the mirror fails or when a private repository rejects anonymous access', async () => {
  const recorded: [string, boolean][] = []
  const route: PublicGithubRoute = {
    urls: url => url === DIRECT_REPO ? [MIRROR_REPO, DIRECT_REPO] : [url],
    record: (candidate, ok) => { recorded.push([candidate, ok]) },
    gitEnvironment: async () => ({}),
  }
  const { dir, manager } = await createManager(route)
  const checkGit = vi.spyOn(githubConnection, 'checkGitConnection')
    .mockResolvedValueOnce({
      argv: ['git', 'ls-remote'], exitCode: 128, output: 'Repository not found', truncated: false,
      logPath: join(dir, 'git.log'), kind: 'unknown',
    })
  const pnpmArgs: (readonly string[])[] = []
  const runPnpm = vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, args) => {
    pnpmArgs.push(args)
    writeInstalledBundle(dir, 'dsh-private', `github:acme/dsh-demo#${COMMIT}`)
    return { exitCode: 0, output: 'Done', truncated: false, logPath: join(dir, 'pnpm.log') }
  })
  onTestFinished(() => { checkGit.mockRestore(); runPnpm.mockRestore() })

  const privateResult = await manager.installBundle(`github:acme/dsh-demo#${COMMIT}`, { enabled: false })
  expect(privateResult.application).not.toBe('failed')
  // Private repositories do not mark the mirror unhealthy and hand the original spec to pnpm.
  expect(recorded).toEqual([])
  expect(pnpmArgs[0]?.[1]).toBe(`github:acme/dsh-demo#${COMMIT}`)
})

it('prioritizes npmmirror before official npmjs in community mode and injects gitMirrorEnvironment for registry installs', async () => {
  const route: PublicGithubRoute = {
    urls: url => [url],
    record: () => {},
    gitEnvironment: async () => ({}),
    gitMirrorEnvironment: async () => ({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.https://gh-proxy.com/https://github.com/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/',
    }),
  }
  const { dir, manager } = await createManager(route)
  vi.spyOn(operations, 'readProfileRegistry').mockResolvedValue('https://registry.npmjs.org/')
  const regs = await manager.registries()
  expect(regs.registry).toBe('https://registry.npmmirror.com/')
  expect(regs.fallbackRegistries).toContain('https://registry.npmjs.org/')

  const capturedEnvs: (Readonly<Record<string, string>> | undefined)[] = []
  vi.spyOn(operations, 'runProfilePnpm').mockImplementation(async (_context, _args, opts) => {
    capturedEnvs.push(opts.env)
    writeInstalledBundle(dir, 'dsh-reg-plugin', '^1.0.0')
    return { exitCode: 0, output: 'Done', truncated: false, logPath: join(dir, 'pnpm.log') }
  })

  const installed = await manager.installBundle('dsh-reg-plugin', { enabled: false })
  expect(installed.application).not.toBe('failed')
  expect(capturedEnvs[0]?.GIT_CONFIG_COUNT).toBe('1')
})
