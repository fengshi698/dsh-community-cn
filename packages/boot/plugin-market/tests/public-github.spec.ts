/** Public GitHub acceleration and fallback for market indexes, entry details, icons, and Git repository caches. */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import type { BundleInfo, ListBundlesOptions } from '@deepseek-ai/dsh-plugin-manager/types'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import PluginMarket from '../src/index.ts'
import { parseIndexBody } from '../src/parse.ts'
import { RepositoryCache } from '../src/repository-cache.ts'

vi.mock('../src/parse-thread.ts', () => ({
  parseIndexInWorker: async (body: Uint8Array, url: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    return await Promise.resolve(parseIndexBody(body, url))
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const RAW_INDEX = 'https://raw.githubusercontent.com/acme/market/main/index.json'
const MIRROR_RAW_INDEX = 'https://gh-proxy.com/' + RAW_INDEX

async function mountMarket(indexes: string[], route: PublicGithubRoute, cacheDir = '/nonexistent/plugin-market-cache') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('publicGithub', route)
  const routes = new Map<string, (request: Request) => Promise<Response>>()
  class Connection extends Service {
    fetch = {
      register: (spec: { path: string; fetch: (request: Request) => Promise<Response> }) => {
        routes.set(spec.path, spec.fetch)
        return () => { routes.delete(spec.path) }
      },
    }
    constructor(inner: Context) { super(inner, 'connection') }
  }
  class Manager extends Service {
    constructor(inner: Context) { super(inner, 'pluginManager') }
    listBundles(query?: ListBundlesOptions): Promise<BundleInfo[]> {
      void query
      return Promise.resolve([])
    }
    listVersionExemptions() { return { exemptions: {}, warnings: [] } }
  }
  await ctx.plugin(Connection)
  await ctx.plugin(Manager)
  await ctx.plugin(PluginMarket, { indexes, detailCacheDir: cacheDir })
  return { ctx, market: ctx.pluginMarket, routes }
}

it('accelerates Raw GitHub indexes, entry READMEs, and icons with fallback on mirror failure', async () => {
  const recorded: [string, boolean][] = []
  const route: PublicGithubRoute = {
    urls: url => (url.startsWith('https://raw.githubusercontent.com/') || url.startsWith('https://github.com/'))
      ? [`https://gh-proxy.com/${url}`, url]
      : [url],
    record: (candidate, ok) => { recorded.push([candidate, ok]) },
    gitEnvironment: async () => ({}),
  }
  const indexDoc = {
    format: 1,
    title: { en: 'Community Market', zh: '社区索引' },
    plugins: [{
      name: 'dsh-hello',
      title: 'Hello',
      icon: 'icons/hello.svg',
      versions: [{
        version: '1.0.0',
        publishTimestamp: 1790000000,
        source: { type: 'git', url: 'https://github.com/acme/dsh-hello', commit: COMMIT },
      }],
    }],
  }
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input)
    requests.push(url)
    // Simulate a mirror 502 on the index, succeeding on direct fallback.
    if (url === MIRROR_RAW_INDEX) return new Response('Bad gateway', { status: 502 })
    if (url === RAW_INDEX) return new Response(JSON.stringify(indexDoc), { status: 200 })
    // Accelerated icon hit on the mirror.
    if (url === 'https://gh-proxy.com/https://raw.githubusercontent.com/acme/market/main/icons/hello.svg') {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { status: 200 })
    }
    // Locale probes 404 authoritatively on the mirror without hitting direct raw.githubusercontent.com.
    if (url.startsWith('https://gh-proxy.com/https://raw.githubusercontent.com/acme/dsh-hello/') && url.includes('/locale/')) {
      return new Response('Not Found', { status: 404 })
    }
    if (url === 'https://gh-proxy.com/https://github.com/acme/dsh-hello.git/info/refs?service=git-upload-pack') {
      return new Response('', { status: 200 })
    }
    if (url === `https://gh-proxy.com/https://raw.githubusercontent.com/acme/dsh-hello/${COMMIT}/README.md`) {
      return new Response('# Hello from mirror\n', { status: 200 })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }))

  const { market, routes } = await mountMarket([RAW_INDEX], route)
  const page = await market.search(RAW_INDEX, { sort: { kind: 'index' }, offset: 0, limit: 20 })
  expect(page.entries).toHaveLength(1)
  expect(page.entries[0]?.icon).toBe(`api/plugin-market/icon?url=${encodeURIComponent(RAW_INDEX)}&name=dsh-hello`)

  const iconHandler = routes.get('/api/plugin-market/icon')
  expect(iconHandler).toBeTypeOf('function')
  const iconResponse = await iconHandler!(new Request(`http://127.0.0.1/api/plugin-market/icon?url=${encodeURIComponent(RAW_INDEX)}&name=dsh-hello`))
  expect(iconResponse.status).toBe(200)
  expect(iconResponse.headers.get('Content-Type')).toBe('image/svg+xml')
  expect(iconResponse.headers.get('Content-Security-Policy')).toContain("default-src 'none'")

  const detail = await market.readEntryDetail(RAW_INDEX, 'dsh-hello', '1.0.0', 'zh-CN')
  expect(detail).toMatchObject({ status: 'found', markdown: '# Hello from mirror\n' })
  // Locale 404s and smart-HTTP public-repo checks stayed on the mirror without falling back to blocked GitHub hosts.
  expect(requests.filter(url => url.startsWith('https://raw.githubusercontent.com/acme/dsh-hello/'))).toEqual([])
  expect(requests.filter(url => url.startsWith('https://github.com/acme/dsh-hello'))).toEqual([])
  expect(recorded.some(([url, ok]) => url === MIRROR_RAW_INDEX && !ok)).toBe(true)
})

it('uses mirror Git candidates and fallback in RepositoryCache', async () => {
  const root = join(tmpdir(), `dsh-market-git-mirror-${randomBytes(8).toString('hex')}`)
  mkdirSync(join(root, 'home'), { recursive: true })
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  vi.stubEnv('HOME', join(root, 'home'))
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'home'))

  const sourceDir = join(root, 'source')
  mkdirSync(sourceDir, { recursive: true })
  const cleanEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const runGit = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd: sourceDir, encoding: 'utf8', env: cleanEnv }).trim()
  runGit('init', '--quiet', '--initial-branch=main')
  runGit('config', 'uploadpack.allowFilter', 'true')
  runGit('config', 'uploadpack.allowAnySHA1InWant', 'true')
  mkdirSync(dirname(join(sourceDir, 'index.json')), { recursive: true })
  writeFileSync(join(sourceDir, 'index.json'), '{"format":1}')
  runGit('add', '-A')
  runGit('commit', '--quiet', '-m', 'init')

  const brokenUrl = pathToFileURL(join(root, 'missing-mirror.git')).href
  const workingUrl = pathToFileURL(sourceDir).href
  const mirrorIndexUrl = 'https://gh-proxy.com/https://github.com/acme/index.git'
  const sshHelper = join(root, 'index-ssh.cjs')
  writeFileSync(sshHelper, `
const { spawnSync } = require('node:child_process')
if (process.argv[2] === '-G') process.exit(0)
const result = spawnSync('git', ['upload-pack', process.env.PLUGIN_MARKET_TEST_REPOSITORY], { stdio: 'inherit' })
process.exit(result.status ?? 1)
`)
  writeFileSync(
    join(root, 'home', '.gitconfig'),
    `[url "ssh://git@mirror.example/acme/index.git"]\n insteadOf = ${mirrorIndexUrl}\n`,
  )
  vi.stubEnv('PLUGIN_MARKET_TEST_NODE', process.execPath)
  vi.stubEnv('PLUGIN_MARKET_TEST_SSH', sshHelper)
  vi.stubEnv('PLUGIN_MARKET_TEST_REPOSITORY', sourceDir)
  vi.stubEnv('GIT_SSH_COMMAND', '"$PLUGIN_MARKET_TEST_NODE" "$PLUGIN_MARKET_TEST_SSH"')

  const gitEnvCalled = vi.fn(async () => ({ DSH_MANAGED_GIT_MARKER: '1' }))
  const recorded: [string, boolean][] = []
  const lifetime = new AbortController()
  const cache = new RepositoryCache({
    dir: join(root, 'cache'),
    maxRepositoryBytes: 10 * 1024 * 1024,
    maxCacheBytes: 50 * 1024 * 1024,
    timeoutMs: 15_000,
    ttlMs: 60_000,
    transports: ['file', 'ssh'],
    lifetime: lifetime.signal,
    sizePollMs: 10,
    publicGithub: () => ({
      urls: url => url.endsWith('/index.git') ? [mirrorIndexUrl, url] : [brokenUrl, workingUrl],
      record: (candidate, ok) => { recorded.push([candidate, ok]) },
      gitEnvironment: gitEnvCalled,
    }),
  })
  onTestFinished(async () => { lifetime.abort(); await cache.settled() })

  const detailBytes = await cache.read('https://github.com/acme/market.git', undefined, 'index.json', 1024 * 1024, new AbortController().signal)
  expect(new TextDecoder().decode(detailBytes)).toBe('{"format":1}')
  expect(gitEnvCalled).toHaveBeenCalled()
  expect(recorded).toContainEqual([workingUrl, true])

  const indexBytes = await cache.readIndex('https://github.com/acme/index.git', undefined, 'index.json', 1024 * 1024, new AbortController().signal)
  expect(new TextDecoder().decode(indexBytes)).toBe('{"format":1}')
  expect(recorded).toContainEqual([mirrorIndexUrl, true])
})
