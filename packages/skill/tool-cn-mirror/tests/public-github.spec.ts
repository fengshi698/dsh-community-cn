import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createPublicGithubRoute, PUBLIC_GITHUB_MIRRORS } from '../src/public-github.ts'

describe('createPublicGithubRoute', () => {
  const signal = new AbortController().signal

  function makeRoute(origin: 'system' | 'managed' | 'offline' = 'system', mirrors: readonly string[] = PUBLIC_GITHUB_MIRRORS) {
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
      mirrors,
    )
    return { route, prepare, launchEnvironment, root }
  }

  it('ACCELERATES anonymous public GitHub Raw, API, blob, repository, release, and codeload URLs across mirrors', () => {
    const { route } = makeRoute()
    expect(route.urls('https://raw.githubusercontent.com/acme/market/main/index.json')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://raw.githubusercontent.com/acme/market/main/index.json`),
      'https://raw.githubusercontent.com/acme/market/main/index.json',
    ])
    expect(route.urls('https://api.github.com/repos/acme/plugin/contents?ref=main')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://api.github.com/repos/acme/plugin/contents?ref=main`),
      'https://api.github.com/repos/acme/plugin/contents?ref=main',
    ])
    expect(route.urls('https://github.com/acme/plugin/blob/main/SKILL.md')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://github.com/acme/plugin/blob/main/SKILL.md`),
      'https://github.com/acme/plugin/blob/main/SKILL.md',
    ])
    expect(route.urls('https://github.com/acme/plugin.git')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://github.com/acme/plugin.git`),
      'https://github.com/acme/plugin.git',
    ])
    expect(route.urls('https://github.com/acme/plugin.git/info/refs?service=git-upload-pack')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://github.com/acme/plugin.git/info/refs?service=git-upload-pack`),
      'https://github.com/acme/plugin.git/info/refs?service=git-upload-pack',
    ])
    expect(route.urls('https://github.com/acme/plugin/releases/download/v1.0.0/plugin-1.0.0.tgz')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://github.com/acme/plugin/releases/download/v1.0.0/plugin-1.0.0.tgz`),
      'https://github.com/acme/plugin/releases/download/v1.0.0/plugin-1.0.0.tgz',
    ])
    expect(route.urls('https://codeload.github.com/acme/plugin/tar.gz/0123456789abcdef0123456789abcdef01234567')).toEqual([
      ...PUBLIC_GITHUB_MIRRORS.map(prefix => `${prefix}https://github.com/acme/plugin/archive/0123456789abcdef0123456789abcdef01234567.tar.gz`),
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

  it('demotes a failing mirror to the remaining mirrors and ignores non-GitHub hosts', () => {
    const { route } = makeRoute('system', ['https://gh-proxy.com/', 'https://gh-proxy.org/'])
    const target = 'https://raw.githubusercontent.com/acme/market/main/index.json'
    const firstMirror = 'https://gh-proxy.com/' + target
    const secondMirror = 'https://gh-proxy.org/' + target
    route.record(firstMirror, false, 500)
    expect(route.urls(target)).toEqual([secondMirror, target, firstMirror])
    route.record('https://gitee.com/acme/release.tgz', true, 50, 1024)
    route.record(secondMirror, false, 500)
    expect(route.urls(target)).toEqual([target, firstMirror, secondMirror])
    route.record(target, false, 5000)
    route.record(firstMirror, true, 80, 2048)
    expect(route.urls(target)).toEqual([firstMirror, secondMirror, target])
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
