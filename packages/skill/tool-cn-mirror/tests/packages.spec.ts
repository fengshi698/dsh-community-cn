/** Per-command registry and binary mirror routing. All simulated user and project configuration lives under a fresh directory. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PackageRouter } from '../src/packages.ts'
import { npmMirrors, pythonMirrors } from '../src/sources.ts'
import { downloadConfig } from '../src/transport.ts'

let root: string
let cwd: string
const get = vi.fn<typeof fetch>()
const signal = new AbortController().signal
const MISSING_PACKAGES = new Set(['private-lib', '@private/secret', 'other'])

function route(command: string, shell?: 'bash' | 'pwsh') {
  return new PackageRouter(downloadConfig({ probeConcurrency: 1 })).route(command, cwd, root, signal, undefined, undefined, shell)
}

function index(url: string, init?: RequestInit) {
  if (init?.method === 'HEAD') return new Response(null, { status: 200 })
  if (url.endsWith('/-/ping')) return Response.json({})
  if (url.endsWith('/simple/')) return new Response('<a href="requests/">requests</a>', { headers: { 'content-type': 'text/html' } })
  if (url.includes('/simple/')) {
    const name = url.split('/simple/')[1]?.replace(/\/+$/u, '') ?? ''
    if (MISSING_PACKAGES.has(name)) return new Response('Not Found', { status: 404 })
    return new Response('<a href="file.whl">' + name + '</a>', { headers: { 'content-type': 'text/html' } })
  }
  const base = npmMirrors.find(mirror => url.startsWith(mirror + '/'))
  const name = base ? url.slice(base.length + 1) : url.split('/').filter(Boolean).at(-1)!
  if (MISSING_PACKAGES.has(name)) return new Response('Not Found', { status: 404 })
  return Response.json({ name })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'public-packages-'))
  cwd = join(root, 'demo')
  await mkdir(cwd)
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  const scrub = new RegExp(
    '^(?:npm_|pnpm_|pip_|uv_|node_auth|virtual_env|xdg_config_home|appdata|playwright_|puppeteer_|electron_|sharp_|https?_proxy|all_proxy)',
    'iu',
  )
  for (const key of Object.keys(process.env)) {
    if (scrub.test(key)) {
      vi.stubEnv(key, undefined)
    }
  }
  get.mockReset().mockImplementation(async (url, init) => index(typeof url === 'string' ? url : 'unexpected', init))
  vi.stubGlobal('fetch', get)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it('keeps registry metadata probes limited to two hosts when the first pair is available', async () => {
  const router = new PackageRouter(downloadConfig({}))
  expect(await router.route('pip install requests', cwd, root, signal)).toContain(pythonMirrors[0])
  expect(get.mock.calls.map(([url]) => url)).toEqual(pythonMirrors.slice(0, 2).map(base => base + '/simple/requests/'))
})

it.each(['pip', 'pip3', 'python -m pip', 'python3 -m pip', 'uv pip'])('scopes the selected index to one %s install', async (manager) => {
  const prefix = manager + ' install'
  expect(await route(prefix + ' -U requests==2.32.4 pillow')).toBe(prefix + ' --index-url=' + pythonMirrors[0] + '/simple/ -U requests==2.32.4 pillow')
  expect(get).toHaveBeenCalledWith(pythonMirrors[0] + '/simple/requests/', expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
  expect(process.env.PIP_INDEX_URL).toBeUndefined()
})

it.each([
  'npm i lodash',
  'npm install --ignore-scripts is-number@7.0.0',
  'pnpm add -D typescript',
  'npx -y prettier --version',
  'npx -y prettier file.js',
  'npx create-vite@latest my-app --template react-ts',
])('preserves manager arguments in %s', async (command) => {
  const manager = command.split(' ')[0]!
  const flags = manager === 'npm' ? ' --omit-lockfile-registry-resolved' : ''
  expect(await route(command)).toBe(manager + ' --registry=' + npmMirrors[0] + '/' + flags + command.slice(manager.length))
  expect(process.env.npm_config_registry).toBeUndefined()
})

it('uses --config.registry for pnpm dlx and supports scoped and unlisted public packages', async () => {
  expect(await route('pnpm dlx prettier -v'))
    .toBe('pnpm --config.registry=' + npmMirrors[0] + '/ dlx prettier -v')
  expect(await route('pnpm dlx shadcn@latest init'))
    .toBe('pnpm --config.registry=' + npmMirrors[0] + '/ dlx shadcn@latest init')
  expect(await route('npm i @types/node@^22.0.0 lucide-react'))
    .toBe('npm --registry=' + npmMirrors[0] + '/ --omit-lockfile-registry-resolved i @types/node@^22.0.0 lucide-react')
  expect(await route('pip install streamlit "fastapi[standard]>=0.110"'))
    .toBe('pip install --index-url=' + pythonMirrors[0] + '/simple/ streamlit "fastapi[standard]>=0.110"')
})

it('accelerates uv add, uv sync, uvx, uv run --with, and uv python install', async () => {
  expect(await route('uv add httpx akshare'))
    .toBe('uv add --default-index=' + pythonMirrors[0] + '/simple/ httpx akshare')
  expect(await route('uvx ruff check src'))
    .toBe('uvx --default-index=' + pythonMirrors[0] + '/simple/ ruff check src')
  expect(await route('uv run --with rich script.py --flag'))
    .toBe('uv run --default-index=' + pythonMirrors[0] + '/simple/ --with rich script.py --flag')
  expect(await route('uv python install 3.12'))
    .toBe('uv python install --mirror=https://registry.npmmirror.com/-/binary/python-build-standalone 3.12')

  await writeFile(join(cwd, 'pyproject.toml'), '[project]\nname = "demo"\ndependencies = ["httpx>=0.27"]\n')
  expect(await route('uv sync --frozen'))
    .toBe('uv sync --default-index=' + pythonMirrors[0] + '/simple/ --frozen')

  await writeFile(join(cwd, 'pyproject.toml'), '[project]\nname = "demo"\n[[tool.uv.index]]\nurl = "https://private.example/simple"\n')
  expect(await route('uv sync')).toBe('uv sync')
})

it('injects binary mirror prefixes in fresh shells for Playwright, Puppeteer, Electron, and Sharp', async () => {
  expect(await route('npm i -D @playwright/test', 'bash'))
    .toBe("PLAYWRIGHT_DOWNLOAD_HOST='https://registry.npmmirror.com/-/binary/playwright' npm --registry=" + npmMirrors[0] + '/ --omit-lockfile-registry-resolved i -D @playwright/test')
  expect(await route('playwright install chromium', 'bash'))
    .toBe("PLAYWRIGHT_DOWNLOAD_HOST='https://registry.npmmirror.com/-/binary/playwright' playwright install chromium")
  expect(await route('python3 -m playwright install', 'pwsh'))
    .toBe("$env:PLAYWRIGHT_DOWNLOAD_HOST='https://registry.npmmirror.com/-/binary/playwright'; python3 -m playwright install")
  expect(await route('pnpm add electron sharp', 'bash'))
    .toContain("ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/' SHARP_DIST_BASE_URL='https://registry.npmmirror.com/-/binary/sharp-libvips' pnpm --registry=")
})

it('recognizes only the exact Python and pnpm paths from the bundled runtime', async () => {
  const python = '/ds h/dependencies/python/bin/python3'
  const node = '/ds h/dependencies/node/bin/node'
  const pnpm = '/ds h/dependencies/pnpm/bin/pnpm.mjs'
  const runtime = { ensure: async () => ({ python, node, pnpm, pythonPackages: '', pythonDistributions: {} }) }
  const router = new PackageRouter(downloadConfig({ probeConcurrency: 1 }))
  const run = (command: string) => router.route(command, cwd, root, signal, undefined, runtime)
  expect(await run("'" + python + "' -m pip install idna")).toContain(' -m pip install --index-url=')
  expect(await run("& '" + node + "' '" + pnpm + "' add yaml")).toContain("pnpm.mjs' --registry=")
  const other = '/custom/dependencies/python/bin/python3 -m pip install idna'
  expect(await run(other)).toBe(other)
})

it.each([
  'pip install -i https://registry.example requests',
  'pip install ./requests', 'pip install numpy; echo ok', 'pip install "requests" && echo done',
  'npm i lodash --registry=https://custom.example', 'python -c "pip install idna"',
  'npm publish', 'pnpm add git+https://github.com/acme/private', 'uv pip install -r other.txt',
  'npx --registry=https://custom.example prettier file.js',
])('leaves unclassified or customized commands untouched without probing (%s)', async (command) => {
  expect(await route(command)).toBe(command)
  expect(get).not.toHaveBeenCalled()
})

it.each([
  'npm install private-lib',
  'npm i @private/secret',
])('leaves unpublished private package names untouched after 404 without demoting healthy mirrors (%s)', async (command) => {
  const router = new PackageRouter(downloadConfig({ probeConcurrency: 1 }))
  expect(await router.route(command, cwd, root, signal)).toBe(command)
  expect(await router.route('npm i lodash', cwd, root, signal)).toContain(npmMirrors[0])
})

it('checks all entries before probing a project and accelerates private:true app manifests while skipping local specs', async () => {
  const manifest = join(cwd, 'package.json')
  const requirements = join(cwd, 'requirements.txt')
  await writeFile(manifest, JSON.stringify({ dependencies: { local: 'file:../local' } }))
  await writeFile(requirements, 'idna==3.10\n--extra-index-url https://private.example\n')
  expect(await route('npm install')).toBe('npm install')
  expect(await route('pip install -r requirements.txt')).toBe('pip install -r requirements.txt')
  expect(get).not.toHaveBeenCalled()
  await writeFile(manifest, JSON.stringify({ private: true, dependencies: { lodash: '^4.0.0' } }))
  await writeFile(requirements, 'idna==3.10\n# project\n')
  expect(await route('pnpm install')).toContain('--registry=')
  expect(await route('pip install -r requirements.txt')).toContain('--index-url=')
  expect(get.mock.calls.map(([url]) => url)).toEqual([npmMirrors[0] + '/lodash', pythonMirrors[0] + '/simple/idna/'])

  // Standalone npx/global and virtualenv pip calls succeed even when a lockfile is present.
  await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n')
  expect(await route('npx -y prettier --version')).toContain(`--registry=${npmMirrors[0]}/`)
  expect(await route('npm i -g typescript')).toContain(`--registry=${npmMirrors[0]}/`)
  expect(await route('.venv/bin/pip install --break-system-packages requests')).toContain(`--index-url=${pythonMirrors[0]}/simple/`)
})

it('defers to user, environment, and project configuration without a network request', async () => {
  vi.stubEnv('PIP_INDEX_URL', 'https://private.example/simple')
  expect(await route('pip install requests')).toBe('pip install requests')
  vi.stubEnv('NPM_TOKEN', 'fixture')
  expect(await route('npm install lodash')).toBe('npm install lodash')
  vi.stubEnv('NPM_TOKEN', undefined)
  await writeFile(join(root, '.npmrc'), 'registry=https://private.example')
  expect(await route('pnpm add lodash')).toBe('pnpm add lodash')
  expect(get).not.toHaveBeenCalled()
})

it('skips a bad mirror, remembers a failed install, and keeps the original command if no index works', async () => {
  const router = new PackageRouter(downloadConfig({ probeConcurrency: 1 }))
  const token = Symbol('execution')
  const run = () => router.route('npm i lodash', cwd, root, signal, token)
  get.mockResolvedValueOnce(Response.json({ error: 'not found' }))
  expect(await run()).toContain(npmMirrors[1])
  router.finish(token, 'ETIMEDOUT\n[exit code: 1]')
  get.mockRejectedValue(new TypeError('offline'))
  expect(await run()).toBe('npm i lodash')
  expect(get.mock.calls).toHaveLength(5)
  expect(get.mock.calls[2]?.[0]).toBe(npmMirrors[2] + '/lodash')
  const controller = new AbortController()
  controller.abort()
  await expect(router.route('npm i lodash', cwd, root, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
