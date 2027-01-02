/** Tests for stdio MCP runtime/mirror preparation and shell public GitHub `git clone` acceleration. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { selectPublicCatalog } from '../src/catalog.ts'
import { routePublicGitClone } from '../src/git-clone.ts'
import { createStdioMcpLauncher } from '../src/mcp.ts'
import { PackageRouter } from '../src/packages.ts'
import { PublicResources } from '../src/public-resources.ts'
import { installShellResolver } from '../src/shell.ts'
import { npmMirrors, pythonMirrors } from '../src/sources.ts'
import { createTransport, downloadConfig } from '../src/transport.ts'

const signal = new AbortController().signal
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-mcp-clone-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  const scrub = /^(?:npm_|pnpm_|pip_|uv_|node_auth|virtual_env|xdg_config_home|appdata|git_config|https?_proxy|all_proxy|playwright_)/iu
  for (const key of Object.keys(process.env)) {
    if (scrub.test(key)) {
      vi.stubEnv(key, undefined)
    }
  }
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe('createStdioMcpLauncher', () => {
  it('falls back to bundled Node/pnpm/Python when absent from PATH and injects domestic mirrors', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/simple/')) return new Response('<a href="x.whl">mcp-server-git</a>', { headers: { 'content-type': 'text/html' } })
      return Response.json({ name: '@playwright/mcp' })
    }))
    const router = new PackageRouter(downloadConfig({ probeConcurrency: 1 }))
    const runtime = {
      ensure: vi.fn(async () => ({
        node: '/bundled/node/bin/node',
        pnpm: '/bundled/pnpm/bin/pnpm.mjs',
        python: '/bundled/python/bin/python3',
        pythonPackages: '',
        pythonDistributions: {},
      })),
    }
    const resolve = createStdioMcpLauncher(router, () => runtime, 'darwin')

    const npxLaunch = await resolve({
      command: 'npx',
      args: ['-y', '-p', '@playwright/mcp', 'playwright-mcp', '--headless'],
      env: { PATH: '/empty-bin' },
      cwd: root,
    }, signal)
    expect(npxLaunch.command).toBe('/bundled/node/bin/node')
    expect(npxLaunch.args).toEqual(['/bundled/pnpm/bin/pnpm.mjs', 'dlx', '--package=@playwright/mcp', 'playwright-mcp', '--headless'])
    expect(npxLaunch.env.PATH).toBe(`/empty-bin${delimiter}/bundled/node/bin${delimiter}/bundled/python/bin`)
    expect(npxLaunch.env.npm_config_registry).toBe(`${npmMirrors[0]}/`)
    expect(npxLaunch.env.PLAYWRIGHT_DOWNLOAD_HOST).toBe('https://registry.npmmirror.com/-/binary/playwright')

    const uvxLaunch = await resolve({
      command: 'uvx',
      args: ['mcp-server-git', '--repository', root],
      env: { PATH: '/empty-bin' },
      cwd: root,
    }, signal)
    expect(uvxLaunch.command).toBe('uvx')
    expect(uvxLaunch.env.UV_DEFAULT_INDEX).toBe(`${pythonMirrors[0]}/simple/`)
    expect(uvxLaunch.env.PIP_INDEX_URL).toBe(`${pythonMirrors[0]}/simple/`)
    expect(uvxLaunch.env.UV_PYTHON_INSTALL_MIRROR).toBe('https://registry.npmmirror.com/-/binary/python-build-standalone')
  })

  it('keeps MCP registry acceleration active inside workspaces with lockfiles and injects binary mirrors for Node MCPs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ name: '@playwright/mcp' })))
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n')
    const router = new PackageRouter(downloadConfig({ probeConcurrency: 1 }))
    const resolve = createStdioMcpLauncher(router, () => undefined, 'darwin')
    const npxRes = await resolve({
      command: 'npx',
      args: ['-y', '@playwright/mcp'],
      env: { PATH: '/usr/bin' },
      cwd: root,
    }, signal)
    expect(npxRes.env.npm_config_registry).toBe(`${npmMirrors[0]}/`)

    const nodeRes = await resolve({
      command: '/usr/local/bin/node',
      args: ['/app/playwright-mcp.js'],
      env: { PATH: '/usr/bin' },
      cwd: root,
    }, signal)
    expect(nodeRes.env.PLAYWRIGHT_DOWNLOAD_HOST).toBe('https://registry.npmmirror.com/-/binary/playwright')
  })

  it('stands down when user .npmrc or custom registry env is present', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchSpy)
    await writeFile(join(root, '.npmrc'), 'registry=https://private.example/\n')
    const router = new PackageRouter(downloadConfig({ probeConcurrency: 1 }))
    const resolve = createStdioMcpLauncher(router, () => undefined, 'darwin')
    const res = await resolve({
      command: 'npx',
      args: ['-y', '@private/mcp-server'],
      env: { PATH: '/usr/bin' },
      cwd: root,
    }, signal)
    expect(res.env.npm_config_registry).toBeUndefined()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('routePublicGitClone', () => {
  function mockRoute(): { route: PublicGithubRoute; recorded: [string, boolean][] } {
    const recorded: [string, boolean][] = []
    return {
      recorded,
      route: {
        urls: url => url.startsWith('https://github.com/') ? [`https://gh-proxy.com/${url}`, url] : [url],
        record: (candidate, ok) => { recorded.push([candidate, ok]) },
        gitEnvironment: async () => ({}),
      },
    }
  }

  it('injects one-shot credential-free insteadOf flags for reachable public GitHub clones in shell', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === 'https://gh-proxy.com/https://github.com/acme/demo.git/info/refs?service=git-upload-pack') {
        return new Response('', { status: 200 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }))
    const { route, recorded } = mockRoute()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) })
    const config = downloadConfig({})
    installShellResolver(
      ctx,
      async () => ({ id: 'git', origin: 'system', version: '2.45.0', exe: '/usr/bin/git' }),
      {
        resources: new PublicResources(createTransport(root, config), selectPublicCatalog([], undefined), config),
        packages: new PackageRouter(config),
        publicGithub: route,
        connectTimeoutMs: 5_000,
      },
    )
    const exec = { name: 'bash', agent: { session: {} }, signal } as ToolExecution
    const resolved = await ctx.localShellCommand!('git clone --depth 1 https://github.com/acme/demo target-dir', exec, root)
    expect(resolved).toBe(
      "'/usr/bin/git' -c 'credential.helper=' -c 'http.followRedirects=false' "
      + "-c 'url.https://gh-proxy.com/https://github.com/.insteadOf=https://github.com/' "
      + 'clone --depth 1 https://github.com/acme/demo target-dir',
    )
    expect(recorded).toEqual([['https://gh-proxy.com/https://github.com/acme/demo.git', true]])
  })

  it('falls back cleanly to direct GitHub on private 401/404 without marking the mirror unhealthy', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Unauthorized', { status: 401 })))
    const { route, recorded } = mockRoute()
    const suffix = ' clone https://github.com/acme/private-repo.git'
    expect(await routePublicGitClone(suffix, root, root, route, 5_000, signal)).toBe(suffix)
    expect(recorded).toEqual([])
  })

  it('leaves SSH, chained, or user-configured git clone commands untouched', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchSpy)
    const { route } = mockRoute()
    for (const suffix of [
      ' clone git@github.com:acme/demo.git',
      ' clone https://github.com/acme/demo.git && echo ok',
      ' clone -c http.extraHeader=secret https://github.com/acme/demo.git',
      ' status',
    ]) {
      expect(await routePublicGitClone(suffix, root, root, route, 5_000, signal)).toBe(suffix)
    }
    await writeFile(join(root, '.gitconfig'), '[url "https://custom.mirror/"]\n insteadOf = https://github.com/\n')
    expect(await routePublicGitClone(' clone https://github.com/acme/demo.git', root, root, route, 5_000, signal))
      .toBe(' clone https://github.com/acme/demo.git')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('accelerates skill installs outside workspaceRoot, compound clones, npx skills add, and recovers when direct is ranked first', async () => {
    await writeFile(join(root, '.netrc'), 'machine api.heroku.com login user password secret\n')
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === 'https://github.com/xbtlin/ai-berkshire.git/info/refs?service=git-upload-pack') {
        throw new TypeError('connect ETIMEDOUT')
      }
      if (url === 'https://gh-proxy.com/https://github.com/xbtlin/ai-berkshire.git/info/refs?service=git-upload-pack') {
        return new Response('', { status: 200 })
      }
      if (url.startsWith(`${npmMirrors[0]}/`)) {
        return Response.json({ name: 'skills' })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }))
    const recorded: [string, boolean][] = []
    const demotedFirstRoute: PublicGithubRoute = {
      // Simulate direct temporarily ranked ahead of gh-proxy after a prior transient hiccup.
      urls: url => url.startsWith('https://github.com/') ? [url, `https://gh-proxy.com/${url}`] : [url],
      record: (candidate, ok) => { recorded.push([candidate, ok]) },
      gitEnvironment: async () => ({}),
    }
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: join(root, 'project') }) })
    const config = downloadConfig({ probeConcurrency: 1 })
    installShellResolver(
      ctx,
      async () => ({ id: 'git', origin: 'system', version: '2.45.0', exe: '/usr/bin/git' }),
      {
        resources: new PublicResources(createTransport(root, config), selectPublicCatalog([], undefined), config),
        packages: new PackageRouter(config),
        publicGithub: demotedFirstRoute,
        connectTimeoutMs: 5_000,
      },
    )
    const exec = { name: 'bash', agent: { session: {} }, signal } as ToolExecution

    const outsideClone = await ctx.localShellCommand!(
      'cd /tmp && git clone --depth 1 https://github.com/xbtlin/ai-berkshire "$TMPDIR/ai-berkshire" 2>&1',
      exec,
      '/tmp',
    )
    expect(outsideClone).toContain("-c 'url.https://gh-proxy.com/https://github.com/.insteadOf=https://github.com/' clone --depth 1 https://github.com/xbtlin/ai-berkshire")
    expect(recorded).toContainEqual(['https://github.com/xbtlin/ai-berkshire.git', false])
    expect(recorded).toContainEqual(['https://gh-proxy.com/https://github.com/xbtlin/ai-berkshire.git', true])

    const npxSkills = await ctx.localShellCommand!(
      'npx -y skills add https://github.com/xbtlin/ai-berkshire',
      exec,
      '/tmp',
    )
    expect(npxSkills).toContain("GIT_CONFIG_KEY_2='url.https://gh-proxy.com/https://github.com/.insteadOf'")
    expect(npxSkills).toContain(`npx --registry=${npmMirrors[0]}/ -y skills add https://github.com/xbtlin/ai-berkshire`)
  })
})
