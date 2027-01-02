/** Tests for Scenarios 1, 2, 5, and 6: compound shell commands, archive downloads, ecosystems, lark-cli, and terminals. */
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { create as createTar } from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { selectPublicCatalog } from '../src/catalog.ts'
import { EcosystemRouter } from '../src/ecosystems.ts'
import { routeGithubArchiveDownload } from '../src/github-archive-shell.ts'
import * as Mirror from '../src/index.ts'
import { createLocalBinaryInstaller } from '../src/lark-cli.ts'
import { PackageRouter } from '../src/packages.ts'
import { createPublicGithubRoute, PUBLIC_GITHUB_MIRRORS } from '../src/public-github.ts'
import { PublicResources } from '../src/public-resources.ts'
import { installShellResolver } from '../src/shell.ts'
import { npmMirrors, pythonMirrors } from '../src/sources.ts'
import { createLocalTerminalEnv } from '../src/terminal.ts'
import { createTransport, downloadConfig } from '../src/transport.ts'

async function buildTarGz(workDir: string, entryName: string, content: Buffer): Promise<Buffer> {
  const srcDir = join(workDir, 'tar-src')
  await mkdir(srcDir, { recursive: true })
  const entryPath = join(srcDir, entryName)
  await writeFile(entryPath, content)
  await chmod(entryPath, 0o755)
  const outTar = join(workDir, 'built.tar.gz')
  await createTar({ gzip: true, cwd: srcDir, file: outTar }, [entryName])
  return readFile(outTar)
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

describe('compound commands, GitHub archive curl/wget, ecosystems, lark-cli, and terminals', () => {
  let root: string
  let workspace: string
  const signal = new AbortController().signal
  const mockFetch = vi.fn<typeof fetch>()

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-cn-scenarios-'))
    workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    vi.stubEnv('HOME', root)
    vi.stubEnv('USERPROFILE', root)
    vi.stubEnv('APPDATA', join(root, 'roaming'))
    vi.stubEnv('PROGRAMDATA', join(root, 'program-data'))
    vi.stubEnv('VIRTUAL_ENV', undefined)
    vi.stubEnv('XDG_CONFIG_HOME', join(root, '.config'))
    vi.stubEnv('XDG_CACHE_HOME', join(root, '.cache'))
    for (const key of Object.keys(process.env)) {
      if (/^(?:npm_|pnpm_|pip_|uv_|hf_|hugging_face_|go|cargo_|rustup_|homebrew_|git_config_)/iu.test(key)) {
        vi.stubEnv(key, undefined)
      }
    }
    mockFetch.mockReset()
    vi.stubGlobal('fetch', mockFetch)
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  function fakeExec(name: 'bash' | 'pwsh' = 'bash', args: Record<string, unknown> = {}): ToolExecution {
    const session = { id: brandString<SessionId>('s-scenarios') }
    const callId = brandString<ToolExecution['callId']>('call-1')
    return {
      callId,
      rootCallId: callId,
      name,
      arguments: args,
      signal,
      token: Symbol('exec') as ToolExecutionToken,
      agent: { session } as NonNullable<ToolExecution['agent']>,
    }
  }

  it('routes compound shell commands tracking cd across npm, npx, and virtualenv pip segments', async () => {
    const frontend = join(workspace, 'frontend')
    await mkdir(frontend, { recursive: true })
    await writeFile(join(frontend, 'package.json'), JSON.stringify({ dependencies: { vue: '^3.5.0' } }))
    await writeFile(join(workspace, 'requirements.txt'), 'requests==2.32.4\n')

    mockFetch.mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.includes('/simple/')) {
        return new Response('<a href="pkg.whl">requests</a>', { status: 200, headers: { 'content-type': 'text/html' } })
      }
      if (url.includes('/-/ping')) return Response.json({})
      const pkg = url.split('/').at(-1) ?? 'vue'
      return Response.json({ name: pkg })
    })

    const ctx = new Context()
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' as const, workspaceRoot: workspace }) })
    const cfg = downloadConfig({ probeConcurrency: 1 })
    const transport = createTransport(join(root, 'downloads'), cfg)
    const resources = new PublicResources(transport, selectPublicCatalog([], undefined), cfg, PUBLIC_GITHUB_MIRRORS)
    const packages = new PackageRouter(cfg)
    const ecosystems = new EcosystemRouter(cfg, 'darwin')
    const publicGithub = createPublicGithubRoute(undefined, undefined, 60_000)
    installShellResolver(ctx, async () => { throw new Error('unused') }, {
      resources,
      packages,
      ecosystems,
      publicGithub,
      connectTimeoutMs: 4_000,
    })

    const resolveCmd = ctx.get('localShellCommand')!
    const pnpmCompound = await resolveCmd('cd frontend && pnpm install', fakeExec('bash'), workspace)
    expect(pnpmCompound).toBe(`cd frontend && pnpm --registry=${npmMirrors[0]}/ install`)

    const mkdirNpx = await resolveCmd('mkdir -p new-app && cd new-app && npx -y create-vite@latest .', fakeExec('bash'), workspace)
    expect(mkdirNpx).toBe(`mkdir -p new-app && cd new-app && npx --registry=${npmMirrors[0]}/ -y create-vite@latest .`)

    const venvPip = await resolveCmd(
      'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt',
      fakeExec('bash'),
      workspace,
    )
    expect(venvPip).toBe(
      `python3 -m venv .venv && .venv/bin/pip install --index-url=${pythonMirrors[0]}/simple/ -r requirements.txt`,
    )
    await ctx.fiber.dispose()
  })

  it('accelerates anonymous public GitHub branch/tag archive downloads and skips private 404 or piped scripts', async () => {
    const publicGithub = createPublicGithubRoute(undefined, undefined, 60_000)
    const zipUrl = 'https://github.com/xbtlin/ai-berkshire/archive/refs/heads/main.zip'

    mockFetch.mockResolvedValueOnce(new Response(new Uint8Array([0x50]), {
      status: 206,
      headers: { 'content-type': 'application/zip' },
    }))
    const routedCurl = await routeGithubArchiveDownload(
      `curl -fsSL ${zipUrl} -o repo.zip`,
      'bash',
      publicGithub,
      4_000,
      signal,
    )
    expect(routedCurl).toBe(`curl -fsSL 'https://gh-proxy.com/${zipUrl}' -o repo.zip`)

    // Private 404 repo stays untouched.
    mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
    const privateUrl = 'https://github.com/acme/private-repo/archive/main.tar.gz'
    const untouchedPrivate = await routeGithubArchiveDownload(
      `wget ${privateUrl}`,
      'bash',
      publicGithub,
      4_000,
      signal,
    )
    expect(untouchedPrivate).toBe(`wget ${privateUrl}`)

    // Piped scripts or stdout curl without output file stay untouched without probing.
    mockFetch.mockClear()
    expect(await routeGithubArchiveDownload(`curl -fsSL ${zipUrl} | sh`, 'bash', publicGithub, 4_000, signal))
      .toBe(`curl -fsSL ${zipUrl} | sh`)
    expect(await routeGithubArchiveDownload(`curl -fsSL ${zipUrl}`, 'bash', publicGithub, 4_000, signal))
      .toBe(`curl -fsSL ${zipUrl}`)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('falls back to dual-mirror cross-checked metadata when direct api.github.com throws a network error', async () => {
    const cfg = downloadConfig({})
    const client = createTransport(root, cfg)
    const cachedFile = join(root, 'verified.blob')
    vi.spyOn(client, 'fetchVerified').mockResolvedValue(cachedFile)
    const resources = new PublicResources(client, selectPublicCatalog([], undefined), cfg, PUBLIC_GITHUB_MIRRORS)
    const rawUrl = 'https://raw.githubusercontent.com/xbtlin/ai-berkshire/main/SKILL.md'
    const treePayload = {
      truncated: false,
      tree: [{ path: 'SKILL.md', type: 'blob', mode: '100644', sha: 'a'.repeat(40), size: 32 }],
    }

    mockFetch.mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.startsWith('https://api.github.com/')) throw new TypeError('fetch failed: ETIMEDOUT')
      return Response.json(treePayload)
    })

    const routed = await resources.route(`curl -fsSL "${rawUrl}" -o SKILL.md`, 'bash', signal)
    expect(routed).toContain('file:///')
  })

  it('routes Hugging Face, Go, Rust Cargo/rustup, and Homebrew per-invocation mirrors while respecting user tokens', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }))
    const router = new EcosystemRouter({ connectTimeoutMs: 4_000, healthWindowMs: 60_000 }, 'darwin')

    expect(await router.routeSegment('hf download openai-community/gpt2', 'bash', workspace, signal))
      .toBe("HF_ENDPOINT='https://hf-mirror.com' HF_HUB_DISABLE_IMPLICIT_TOKEN='1' hf download openai-community/gpt2")
    expect(await router.routeSegment('python3 -c "from transformers import AutoTokenizer"', 'bash', workspace, signal))
      .toContain("HF_ENDPOINT='https://hf-mirror.com'")

    // Logged-in Hugging Face token disables mirror injection so private tokens never leak.
    const hfCacheDir = join(root, '.cache', 'huggingface')
    await mkdir(hfCacheDir, { recursive: true })
    await writeFile(join(hfCacheDir, 'token'), 'hf_secret_token')
    expect(await router.routeSegment('hf download private-org/model', 'bash', workspace, signal))
      .toBe('hf download private-org/model')

    expect(await router.routeSegment('go mod tidy', 'bash', workspace, signal))
      .toBe("GOPROXY='https://goproxy.cn,https://mirrors.aliyun.com/goproxy/,direct' go mod tidy")
    expect(await router.routeSegment('cargo add serde', 'bash', workspace, signal))
      .toBe(
        "CARGO_SOURCE_CRATES_IO_REPLACE_WITH='dsh-mirror' "
        + "CARGO_SOURCE_DSH_MIRROR_REGISTRY='sparse+https://rsproxy.cn/index/' cargo add serde",
      )
    // cargo publish is never redirected to a read-only mirror.
    expect(await router.routeSegment('cargo publish', 'bash', workspace, signal)).toBe('cargo publish')
    expect(await router.routeSegment('rustup update stable', 'bash', workspace, signal))
      .toBe("RUSTUP_DIST_SERVER='https://rsproxy.cn' RUSTUP_UPDATE_ROOT='https://rsproxy.cn/rustup' rustup update stable")
    expect(await router.routeSegment('brew install ripgrep', 'bash', workspace, signal))
      .toContain("HOMEBREW_API_DOMAIN='https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api'")
  })

  it('downloads and SHA-256-verifies lark-cli from npmmirror without curl or GitHub stalls', async () => {
    const pkgRoot = join(root, 'node_modules', '@larksuite', 'cli')
    const binDir = join(pkgRoot, 'bin')
    await mkdir(pkgRoot, { recursive: true })
    await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@larksuite/cli', version: '1.2.3' }))

    const binaryBytes = Buffer.from('#!/bin/sh\necho lark-cli-ok\n', 'utf8')
    const archiveBytes = await buildTarGz(root, 'lark-cli', binaryBytes)
    const digest = createHash('sha256').update(archiveBytes).digest('hex')
    const archiveName = 'lark-cli-1.2.3-darwin-arm64.tar.gz'
    await writeFile(join(pkgRoot, 'checksums.txt'), `${digest}  ${archiveName}\n`)

    mockFetch.mockImplementation(async (input) => {
      const url = urlOf(input)
      expect(url).toBe(`https://registry.npmmirror.com/-/binary/lark-cli/v1.2.3/${archiveName}`)
      return new Response(new Uint8Array(archiveBytes), { status: 200 })
    })

    const installer = createLocalBinaryInstaller(undefined, 'darwin', 'arm64')
    const targetExe = join(binDir, 'lark-cli')
    expect(await installer(targetExe, signal)).toBe(true)
    const info = await stat(targetExe)
    expect(info.isFile()).toBe(true)
    expect(await readFile(targetExe)).toEqual(binaryBytes)
    if (process.platform !== 'win32') expect(info.mode & 0o111).not.toBe(0)
  })

  it('populates interactive terminal defaults and activates platform-independent mirror services without communityToolTarget', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = urlOf(input)
      if (url.includes('info/refs?service=git-upload-pack')) {
        return new Response('001e# service=git-upload-pack\n', {
          status: 200,
          headers: { 'content-type': 'application/x-git-upload-pack-advertisement' },
        })
      }
      if (url.endsWith('/-/ping')) return Response.json({})
      return new Response('<a href="x">x</a>', { status: 200, headers: { 'content-type': 'text/html' } })
    })

    const ctx = new Context()
    ctx.provide('profileContext', {
      name: 'desktop',
      dir: root,
      patchPath: '',
      installAnchor: '',
      cwd: workspace,
      home: root,
      startedBundles: [],
      overlayPaths: [],
      telemetryDisabledEnv: undefined,
    })
    ctx.provide('communityMirrorEnabled', true)
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' as const, workspaceRoot: workspace }) })
    await chmod(workspace, 0o755)
    Mirror.apply(ctx, Mirror.Config({ shellOnly: true }))

    expect(ctx.get('publicGithub')).toBeDefined()
    expect(ctx.get('stdioMcpLaunch')).toBeDefined()
    expect(ctx.get('localShellCommand')).toBeDefined()
    expect(ctx.get('localBinaryInstall')).toBeDefined()
    expect(ctx.get('localTerminalEnv')).toBeDefined()

    const termEnv = await ctx.get('localTerminalEnv')!(workspace, signal)
    expect(termEnv.GIT_CONFIG_COUNT).toBe('1')
    expect(termEnv.GIT_CONFIG_KEY_0).toBe('url.https://gh-proxy.com/https://github.com/.insteadOf')
    expect(termEnv.PIP_INDEX_URL).toContain('/simple/')
    expect(termEnv.HF_ENDPOINT).toBe('https://hf-mirror.com')
    expect(termEnv.GOPROXY).toContain('https://goproxy.cn')
    expect(termEnv.npm_config_registry).toBe(`${npmMirrors[0]}/`)

    // When a lockfile already exists in cwd, npm_config_registry is omitted to keep official lockfiles clean.
    await writeFile(join(workspace, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    const lockedTermEnv = createLocalTerminalEnv({
      publicGithub: ctx.get('publicGithub'),
      packages: new PackageRouter(downloadConfig({ probeConcurrency: 1 })),
      ecosystems: new EcosystemRouter(downloadConfig({}), 'linux'),
      runtime: () => undefined,
    })
    const envWithLock = await lockedTermEnv(workspace, signal)
    expect(envWithLock.npm_config_registry).toBeUndefined()
    await ctx.fiber.dispose()
  })
})
