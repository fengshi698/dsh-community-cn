/** Per-command registry routing. All simulated user and project configuration lives under a fresh directory. */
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

function route(command: string) {
  return new PackageRouter(downloadConfig({ probeConcurrency: 1 })).route(command, cwd, root, signal)
}

function index(url: string) {
  const name = url.split('/').filter(Boolean).at(-1)!
  if (url.includes('/simple/')) return new Response('<a href="file.whl">' + name + '</a>', { headers: { 'content-type': 'text/html' } })
  return Response.json({ name })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'public-packages-'))
  cwd = join(root, 'demo')
  await mkdir(cwd)
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  for (const key of Object.keys(process.env)) {
    if (/^(?:npm_|pnpm_|pip_|uv_|node_auth|virtual_env|xdg_config_home|appdata)/iu.test(key)) vi.stubEnv(key, undefined)
  }
  get.mockReset().mockImplementation(async url => index(typeof url === 'string' ? url : 'unexpected'))
  vi.stubGlobal('fetch', get)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

it.each(['pip', 'pip3', 'python -m pip', 'python3 -m pip', 'uv pip'])('scopes the selected index to one %s install', async (manager) => {
  const prefix = manager + ' install'
  expect(await route(prefix + ' -U requests==2.32.4 pillow')).toBe(prefix + ' --index-url=' + pythonMirrors[0] + '/simple/ -U requests==2.32.4 pillow')
  expect(get).toHaveBeenCalledWith(pythonMirrors[0] + '/simple/requests/', expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
  expect(process.env.PIP_INDEX_URL).toBeUndefined()
})

it.each(['npm i lodash', 'npm install --ignore-scripts is-number@7.0.0', 'pnpm add -D typescript', 'npx -y prettier --version', 'pnpm dlx prettier -v'])('preserves manager arguments in %s', async (command) => {
  const manager = command.split(' ')[0]!
  const flags = manager === 'npm' ? ' --omit-lockfile-registry-resolved' : ''
  expect(await route(command)).toBe(manager + ' --registry=' + npmMirrors[0] + '/' + flags + command.slice(manager.length))
  expect(process.env.npm_config_registry).toBeUndefined()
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
  'npm install private-lib', 'npm i @private/secret', 'pip install -i https://registry.example requests',
  'pip install ./requests', 'pip install numpy; echo ok', 'pip install "requests" && echo done',
  'npx -y prettier file.js', 'npm i lodash --registry=https://custom.example', 'python -c "pip install idna"',
  'npm publish', 'pnpm add git+https://github.com/acme/private', 'uv pip install -r other.txt',
])('leaves unclassified or customized commands untouched (%s)', async (command) => {
  expect(await route(command)).toBe(command)
  expect(get).not.toHaveBeenCalled()
})

it('checks all entries before probing a project and never uploads a manifest', async () => {
  const manifest = join(cwd, 'package.json')
  const requirements = join(cwd, 'requirements.txt')
  await writeFile(manifest, JSON.stringify({ dependencies: { lodash: '^4.0.0', other: '1.0.0' } }))
  await writeFile(requirements, 'idna==3.10\n--extra-index-url https://private.example\n')
  expect(await route('npm install')).toBe('npm install')
  expect(await route('pip install -r requirements.txt')).toBe('pip install -r requirements.txt')
  expect(get).not.toHaveBeenCalled()
  await writeFile(manifest, JSON.stringify({ dependencies: { lodash: '^4.0.0' } }))
  await writeFile(requirements, 'idna==3.10\n# project\n')
  expect(await route('pnpm install')).toContain('--registry=')
  expect(await route('pip install -r requirements.txt')).toContain('--index-url=')
  expect(get.mock.calls.map(([url]) => url)).toEqual([npmMirrors[0] + '/lodash', pythonMirrors[0] + '/simple/idna/'])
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
