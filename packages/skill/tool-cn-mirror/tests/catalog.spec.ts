import { sign } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { selectCatalog, selectPublicCatalog } from '../src/catalog.ts'
import type { Asset, Envelope } from '../src/types.ts'

const { privateKey, publicKey } = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  return generateKeyPairSync('ed25519')
})

describe('public GitHub route catalog', () => {
  const template = { kind: 'raw', prefix: 'https://mirror.example/github/', redirects: ['files.example'] }
  const signRoutes = (templates: object[]) =>
    signBytes(Buffer.from(JSON.stringify({ format: 'dsh-github-mirrors-v1', templates })))

  it('trusts only signed GitHub route rules and ships with direct-only public pins', () => {
    const catalog = selectPublicCatalog([], undefined)
    expect(catalog.templates).toEqual([])
    expect([...catalog.files.values()].map(file => [file.kind, file.bytes])).toEqual([['raw', 1062], ['snapshot', 62088]])
    expect(selectPublicCatalog([], signRoutes([template])).templates).toEqual([template])
    const envelope = signRoutes([template])
    expect(() => selectPublicCatalog([], { ...envelope, payload: signRoutes([]).payload }))
      .toThrow(/invalid or lacks a trusted signature/u)
    expect(() => selectPublicCatalog([], signed(5))).toThrow(/invalid or lacks a trusted signature/u)
  })

  it.each([
    { prefix: 'https://user:FAKE@mirror.example/github/' },
    { prefix: 'https://mirror.example:444/github/' },
    { prefix: 'https://mirror.example/github/?token=FAKE' },
    { prefix: 'http://mirror.example/github/' },
    { prefix: 'https://github.com/' },
    { redirects: ['*.example'] },
  ])('rejects invalid signed GitHub route %j', (change) => {
    expect(() => selectPublicCatalog([], signRoutes([{ ...template, ...change }])))
      .toThrow(/invalid or lacks a trusted signature/u)
  })
})

vi.mock('../src/builtin.ts', async (importOriginal) => {
  const builtin = await importOriginal<typeof import('../src/builtin.ts')>()
  return { ...builtin, catalogPublicKeys: new Map([['test', publicKey]]) }
})

const asset: Asset = {
  id: 'ffmpeg',
  target: 'darwin-arm64',
  version: '9.0',
  bytes: 42,
  sha256: 'a'.repeat(64),
  sources: [{ url: 'https://assets.example/ffmpeg.whl', redirects: ['cdn.example'] }],
  entry: 'binaries/ffmpeg',
  requires: [],
  license: 'GPL-2.0-or-later',
  check: 'ffmpeg',
}

function signBytes(payload: Buffer): Envelope {
  return {
    payload: payload.toString('base64'),
    signature: sign(null, payload, privateKey).toString('base64'),
    keyId: 'test',
  }
}

function signed(revision: number, assets: unknown[] = [asset]): Envelope {
  return signBytes(Buffer.from(JSON.stringify({ revision, assets })))
}

describe('managed tool catalog', () => {
  it('pins FFmpeg wheel sizes and digests for each target', () => {
    const windows = selectCatalog('win32-x64', undefined, undefined)
    const mac = selectCatalog('darwin-arm64', undefined, undefined)
    expect(windows.assets[0]).toMatchObject({
      id: 'ffmpeg', bytes: 38893844,
      sha256: 'c5d528e1daa9c17c71d7a600c31e1a0983ca739a20dd014159b2b7431b0b1ea7',
      entry: 'imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe',
      license: 'GPL-3.0-or-later',
    })
    expect(mac.assets[0]).toMatchObject({
      id: 'ffmpeg', bytes: 22625837,
      sha256: '113f7c0b6ea4bbc67005ddb0d8b63ed27a35b01c13c79ea9c459442f627aa4f3',
      entry: 'imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-v9.0',
      license: 'GPL-2.0-or-later',
    })
  })

  it('selects a newer signature over the original UTF-8 JSON bytes', () => {
    const saved = signed(4)
    const revised = { ...asset, license: 'GPL-2.0-or-later · license' }
    const incoming = signBytes(Buffer.from(JSON.stringify({ revision: 5, assets: [revised] }, null, 2)))
    expect(selectCatalog('darwin-arm64', saved, incoming)).toEqual({ revision: 5, assets: [revised] })
  })

  it.each([
    ['older revision', () => signed(3)],
    ['conflicting equal revision', () => signed(4, [{ ...asset, bytes: 84 }])],
    ['tampered payload', () => ({ ...signed(6), payload: signed(5).payload })],
    ['wrong target', () => signed(5, [{ ...asset, target: 'win32-x64' }])],
    ['unknown key', () => ({ ...signed(5), keyId: 'unknown' })],
    ['noncanonical Base64', () => ({ ...signed(5), payload: ` ${signed(5).payload}` })],
    ['non-integer revision', () => signed(5.1)],
    ['empty catalog', () => signed(5, [])],
    ['duplicate tool', () => signed(5, [asset, asset])],
    ['mixed targets', () => signed(5, [asset, { ...asset, id: 'git', check: 'git', target: 'win32-x64' }])],
    ['duplicate source', () => signed(5, [{ ...asset, sources: [...asset.sources, ...asset.sources] }])],
    ['invalid UTF-8', () => {
      const bytes = Buffer.from(JSON.stringify({ revision: 5, assets: [{ ...asset, license: '!' }] }))
      bytes[bytes.indexOf('!')] = 0xff
      return signBytes(bytes)
    }],
    ['script field', () => signed(5, [{ ...asset, command: 'run.sh' }])],
    ['other executable check', () => signed(5, [{ ...asset, check: 'git' }])],
    ['unknown dependency', () => signed(5, [{ ...asset, requires: ['sh'] }])],
    ['relative traversal', () => signed(5, [{ ...asset, entry: '../ffmpeg' }])],
    ['malformed digest', () => signed(5, [{ ...asset, sha256: 'abcd' }])],
    ['unbounded archive size', () => signed(5, [{ ...asset, bytes: Number.MAX_SAFE_INTEGER + 1 }])],
    ['non-HTTPS source', () => signed(5, [{ ...asset, sources: [{ url: 'http://assets.example/tool', redirects: [] }] }])],
    ['source credentials', () => signed(5, [{ ...asset, sources: [{ url: 'https://user@assets.example/tool', redirects: [] }] }])],
    ['wildcard source', () => signed(5, [{ ...asset, sources: [{ url: 'https://*.example/tool', redirects: [] }] }])],
    ['wildcard redirect', () => signed(5, [{ ...asset, sources: [{ url: 'https://assets.example/tool', redirects: ['*.example'] }] }])],
  ] satisfies [string, () => Envelope][])('retains the saved catalog on %s', (_case, incoming) => {
    expect(selectCatalog('darwin-arm64', signed(4), incoming())).toEqual({ revision: 4, assets: [asset] })
  })

  it('uses the built-in catalog when the saved signature fails', () => {
    expect(selectCatalog('darwin-arm64', { ...signed(4), signature: signed(5).signature }, undefined))
      .toEqual(selectCatalog('darwin-arm64', undefined, undefined))
  })

  it('keeps the built-in revision when a signed catalog conflicts at the same revision', () => {
    const builtin = selectCatalog('darwin-arm64', undefined, undefined)
    const conflicting = signed(builtin.revision)
    expect(selectCatalog('darwin-arm64', conflicting, conflicting)).toEqual(builtin)
  })

  it('returns an independent copy of the built-in catalog', () => {
    const catalog = selectCatalog('darwin-arm64', undefined, undefined)
    catalog.assets.splice(0)
    expect(selectCatalog('darwin-arm64', undefined, undefined).assets.map(entry => entry.id)).toEqual(['ffmpeg', 'ffprobe', 'git'])
  })

  it('ignores updates in a build without release keys', async () => {
    const { catalogPublicKeys } = await vi.importActual<typeof import('../src/builtin.ts')>('../src/builtin.ts')
    vi.resetModules()
    vi.doUnmock('../src/builtin.ts')
    try {
      const { selectCatalog: selectWithReleaseKeys } = await import('../src/catalog.ts')
      expect(catalogPublicKeys.size).toBe(0)
      expect(selectWithReleaseKeys('darwin-arm64', signed(4), signed(5)))
        .toEqual(selectWithReleaseKeys('darwin-arm64', undefined, undefined))
    } finally {
      vi.resetModules()
    }
  })
})

it.each(['win32-x64', 'darwin-arm64'] as const)('keeps verified domestic mirrors before the original %s distributions', (target) => {
  const { assets } = selectCatalog(target, undefined, undefined)
  const hosts = assets.map(item => item.sources.map(source => new URL(source.url).hostname))
  expect(hosts[0]).toEqual(['pypi.tuna.tsinghua.edu.cn', 'mirrors.aliyun.com', 'mirrors.ustc.edu.cn',
    'mirrors.cloud.tencent.com', 'repo.huaweicloud.com', 'files.pythonhosted.org'])
  expect(hosts[1]).toEqual(['registry.npmmirror.com', 'mirrors.cloud.tencent.com', 'repo.huaweicloud.com', 'registry.npmjs.org'])
  expect(hosts[2]).toEqual(target === 'win32-x64'
    ? ['mirrors.huaweicloud.com', 'registry.npmmirror.com', 'mirrors.tuna.tsinghua.edu.cn', 'mirror.nju.edu.cn', 'github.com']
    : ['gh-proxy.com', 'github.com'])
})
