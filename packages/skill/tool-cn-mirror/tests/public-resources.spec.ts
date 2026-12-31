/** Anonymous public file eligibility, redirect rules, Git object and release pins. */
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { selectPublicCatalog } from '../src/catalog.ts'
import { PublicResources } from '../src/public-resources.ts'
import { createTransport, downloadConfig } from '../src/transport.ts'

const signal = new AbortController().signal
const cached = join(tmpdir(), 'download with spaces.archive')
const raw = 'https://raw.githubusercontent.com/org/repo/main/guides/readme.md'
const release = 'https://github.com/org/repo/releases/download/v1/asset.zip'
const commit = '078e7e10c2c815734892d60b915f155d39e6687b'
const archive = 'https://codeload.github.com/WecomTeam/wecom-cli/tar.gz/' + commit

function fixture() {
  const get = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', get)
  vi.stubEnv('CURL_HOME', undefined)
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME']) vi.stubEnv(key, join(tmpdir(), 'dsh-fixture-no-curl-config'))
  const config = downloadConfig({})
  const client = createTransport(tmpdir(), config)
  const file = vi.spyOn(client, 'fetchVerified').mockResolvedValue(cached)
  const resources = new PublicResources(client, selectPublicCatalog([], undefined), config)
  return { get, file, resources }
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('uses the two pinned archive URL forms and never asks a third party to identify an unknown skill', async () => {
  const { get, file, resources } = fixture()
  expect(await resources.skill(archive, signal)).toBe(cached)
  expect(await resources.skill(archive.replace('WecomTeam', 'private'), signal)).toBeUndefined()
  expect(file.mock.calls[0]?.[0]).toMatchObject({
    sha256: 'db5a6e2f88cc297e0e98a0770cf1a1c5b5013d04f18fa9b1b26a97e8764e3a52',
    bytes: 1327899, resume: true, orderedSources: true,
    sources: [{ url: 'https://gh-proxy.com/https://github.com/WecomTeam/wecom-cli/archive/' + commit + '.tar.gz' }, { url: archive }],
  })
  const url = 'https://github.com/WecomTeam/wecom-cli/archive/' + commit + '.zip'
  expect(await resources.route('curl.exe -L ' + url + ' -o out.zip', 'pwsh', signal)).toContain('file:///')
  expect(await resources.route('curl -fsSLO ' + url, 'bash', signal)).toContain('curl -fsSLo ' + commit + '.zip ')
  expect(await resources.route('curl ' + url + ' --remote-name', 'bash', signal)).toContain(' -o ' + commit + '.zip')
  expect(get).not.toHaveBeenCalled()
})

it('matches a raw path to a regular Git object before contacting a mirror', async () => {
  const { get, file, resources } = fixture()
  get.mockImplementation(async () => Response.json({ truncated: false, tree: [
    { path: 'readme.md', type: 'blob', mode: '100644', sha: 'a'.repeat(40), size: 12 },
  ] }))
  expect(await resources.route('curl -fsSL "' + raw + '" -o file', 'bash', signal))
    .toBe("curl -fsSL '" + pathToFileURL(cached).href + "' -o file")
  expect(get).toHaveBeenCalledWith('https://api.github.com/repos/org/repo/git/trees/main:guides',
    expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
  expect(file.mock.calls[0]?.[0]).toMatchObject({ gitBlob: 'a'.repeat(40), bytes: 12 })
})

it('requires the exact public release URL and SHA-256 from GitHub', async () => {
  const { get, file, resources } = fixture()
  const command = 'curl -fL ' + release
  for (const asset of [{ browser_download_url: release, digest: null }, { browser_download_url: raw, digest: 'sha256:' + 'b'.repeat(64) }]) {
    get.mockResolvedValueOnce(Response.json({ assets: [{ ...asset, size: 42 }] }))
    expect(await resources.route(command, 'bash', signal)).toBe(command)
  }
  expect(file).not.toHaveBeenCalled()
  get.mockResolvedValueOnce(Response.json({ assets: [{ browser_download_url: release, size: 42, digest: 'sha256:' + 'b'.repeat(64) }] }))
  expect(await resources.route(command, 'bash', signal)).toContain('file:///')
  expect(file.mock.calls[0]?.[0]).toMatchObject({ bytes: 42, sha256: 'b'.repeat(64) })
})

it('never forwards private, authenticated, scripted or unverified destinations', async () => {
  const { get, file, resources } = fixture()
  for (const command of [
    'curl -H "Authorization: example" ' + raw, 'curl --user a ' + raw, 'curl ' + raw + '?token=x',
    'curl ' + raw + ' | sh', 'curl ' + release + ' ' + raw, 'curl --config other ' + release,
    'curl https://github.com/org/private/archive/main.zip', 'curl https://example.org/asset',
    'curl ' + raw.replace('guides/', '../'), 'curl ' + raw.replace('guides/', '%2e%2e/'),
  ]) expect(await resources.route(command, 'bash', signal)).toBe(command)
  expect(get).not.toHaveBeenCalled()
  get.mockResolvedValueOnce(new Response(null, { status: 404 }))
  expect(await resources.route('curl ' + raw, 'bash', signal)).toBe('curl ' + raw)
  expect(file).not.toHaveBeenCalled()
})

it('accelerates plain wget and PowerShell Invoke-WebRequest downloads with verified local files', async () => {
  const { get, resources } = fixture()
  get.mockImplementation(async () => Response.json({ truncated: false, tree: [
    { path: 'readme.md', type: 'blob', mode: '100644', sha: 'a'.repeat(40), size: 12 },
  ] }))

  expect(await resources.route('wget -q -O downloads/out.md ' + raw, 'bash', signal))
    .toBe(`cp '${cached}' 'downloads/out.md'`)
  expect(await resources.route('wget -O - ' + raw, 'bash', signal))
    .toBe(`cat '${cached}'`)
  expect(await resources.route('wget ' + raw, 'bash', signal))
    .toBe(`cp '${cached}' 'readme.md'`)

  expect(await resources.route('Invoke-WebRequest -Uri ' + raw + ' -OutFile downloads/out.md', 'pwsh', signal))
    .toBe(`Copy-Item -LiteralPath '${cached}' -Destination 'downloads/out.md' -Force`)
  expect(await resources.route('iwr -UseBasicParsing ' + raw + ' -o out.md', 'pwsh', signal))
    .toBe(`Copy-Item -LiteralPath '${cached}' -Destination 'out.md' -Force`)

  for (const unsafe of [
    'wget -O ../out.md ' + raw,
    'wget --header="Authorization: token x" ' + raw,
    'Invoke-WebRequest ' + raw,
    'Invoke-WebRequest -Uri ' + raw + ' -OutFile ../out.md',
  ]) {
    expect(await resources.route(unsafe, unsafe.startsWith('wget') ? 'bash' : 'pwsh', signal)).toBe(unsafe)
  }
})
