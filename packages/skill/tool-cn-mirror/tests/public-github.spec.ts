import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createPublicGithubRoute } from '../src/public-github.ts'

describe('createPublicGithubRoute', () => {
  const signal = new AbortController().signal

  function makeRoute(origin: 'system' | 'managed' | 'offline' = 'system') {
    const root = mkdtempSync(join(tmpdir(), 'dsh-public-github-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const managedExe = join(root, 'git-bin', process.platform === 'win32' ? 'git.exe' : 'git')
    const prepare = vi.fn(async () => {
      if (origin === 'offline') throw new HarnessError('offline', 'MANAGED_TOOL_UNAVAILABLE')
      if (origin === 'managed') return { id: 'git' as const, exe: managedExe, version: '2.56.1', origin: 'managed' as const }
      return { id: 'git' as const, exe: '/usr/bin/git', version: '2.45.0', origin: 'system' as const }
    })
    const launchEnvironment = vi.fn(async () => ({ GIT_EXEC_PATH: join(root, 'git-bin').replaceAll('\\', '/') }))
    const route = createPublicGithubRoute(
      { prepare, launchEnvironment },
      () => async () => ({ code: 0, out: 'git version 2.56.1', err: '' }),
      60_000,
    )
    return { route, prepare, launchEnvironment, root }
  }

  it('ACCELERATES anonymous public GitHub Raw, repository, release, and codeload URLs', () => {
    const { route } = makeRoute()
    expect(route.urls('https://raw.githubusercontent.com/acme/market/main/index.json')).toEqual([
      'https://gh-proxy.com/https://raw.githubusercontent.com/acme/market/main/index.json',
      'https://raw.githubusercontent.com/acme/market/main/index.json',
    ])
    expect(route.urls('https://github.com/acme/plugin.git')).toEqual([
      'https://gh-proxy.com/https://github.com/acme/plugin.git',
      'https://github.com/acme/plugin.git',
    ])
    expect(route.urls('https://github.com/acme/plugin.git/info/refs?service=git-upload-pack')).toEqual([
      'https://gh-proxy.com/https://github.com/acme/plugin.git/info/refs?service=git-upload-pack',
      'https://github.com/acme/plugin.git/info/refs?service=git-upload-pack',
    ])
    expect(route.urls('https://github.com/acme/plugin/releases/download/v1.0.0/plugin-1.0.0.tgz')).toEqual([
      'https://gh-proxy.com/https://github.com/acme/plugin/releases/download/v1.0.0/plugin-1.0.0.tgz',
      'https://github.com/acme/plugin/releases/download/v1.0.0/plugin-1.0.0.tgz',
    ])
    expect(route.urls('https://codeload.github.com/acme/plugin/tar.gz/0123456789abcdef0123456789abcdef01234567')).toEqual([
      'https://gh-proxy.com/https://github.com/acme/plugin/archive/0123456789abcdef0123456789abcdef01234567.tar.gz',
      'https://codeload.github.com/acme/plugin/tar.gz/0123456789abcdef0123456789abcdef01234567',
    ])
  })

  it('leaves credentialed, non-HTTPS, non-GitHub, and malformed paths untouched', () => {
    const { route } = makeRoute()
    for (const url of [
      'http://raw.githubusercontent.com/acme/market/main/index.json',
      'https://token@github.com/acme/private.git',
      'https://user:pass@raw.githubusercontent.com/acme/private/main/index.json',
      'https://gitlab.com/acme/plugin.git',
      'https://github.com/acme/plugin.git?token=secret',
      'https://raw.githubusercontent.com/acme//plugin/main/index.json',
    ]) {
      expect(route.urls(url)).toEqual([url])
    }
  })

  it('demotes the mirror after a failure and promotes it again when healthy', () => {
    const { route } = makeRoute()
    const target = 'https://raw.githubusercontent.com/acme/market/main/index.json'
    const mirrored = 'https://gh-proxy.com/' + target
    route.record(mirrored, false, 500)
    expect(route.urls(target)).toEqual([target, mirrored])
    route.record(target, false, 5000)
    route.record(mirrored, true, 80, 2048)
    expect(route.urls(target)).toEqual([mirrored, target])
  })

  it('supplies managed Git environment variables only when managed Git is active', async () => {
    expect(await makeRoute('system').route.gitEnvironment(signal)).toEqual({})
    expect(await makeRoute('offline').route.gitEnvironment(signal)).toEqual({})
    const managed = makeRoute('managed')
    const env = await managed.route.gitEnvironment(signal)
    expect(env.GIT_EXEC_PATH).toContain('git-bin')
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH')
    expect(pathKey).toBeDefined()
    expect(env[pathKey!]).toContain(join(managed.root, 'git-bin'))
  })
})
