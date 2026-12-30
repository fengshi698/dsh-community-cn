/** Acceptance records for one synthetic release. No real model or installer is used. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { qualify, type Evidence } from './qualify.ts'

const platforms = ['windows-10-22h2-x64@19045.1000', 'windows-11-x64@26100.1000', 'macos-14-arm64@14.7', 'macos-current-arm64@26.1']
const native = ['clean-machine', 'offline-start', 'relaunch', 'sign-out', 'no-billing-switch', 'repeat-offline', 'originals',
  'offline-import', 'permission-denied', 'resume-session', 'unavailable-tools', 'coexistence', 'profile-isolation',
  'upgrade', 'rollback', 'uninstall', 'browser-install', 'release-verified', 'channel-stable']
const live = ['account-login', 'model-account', 'model-key', 'xlsx-42', 'video-20mb', 'public-file', 'git-clone',
  'python-import', 'node-import', 'domestic-file-1', 'domestic-file-2']
const fixture = ['packaged-chat', 'auth-failure', 'revoked', 'insufficient-funds', 'timeout', 'rate-limit',
  'disk-full', 'cancel-restart', 'bad-manifest', 'source-html', 'wrong-hash', 'wrong-architecture', 'concurrent', 'interruption', 'persistent-shell']

function allLive(): Evidence[] {
  return platforms.flatMap((platform) => {
    const artifactHash = platform.startsWith('macos') ? 'a'.repeat(64) : 'b'.repeat(64)
    function rows(kind: Evidence['kind'], checks: string[]): Evidence[] {
      return checks.map(check => ({ platform, artifactHash, check, kind, build: '1.0.0', status: 'PASS' }))
    }
    return [...rows('native', native), ...rows('live', live), ...rows('fixture', fixture)]
  })
}

function change(check: string, values: Partial<Evidence>, rows = allLive()): Evidence[] {
  return rows.map(row => row.check === check ? { ...row, ...values } : row)
}

function keyOnlyWithDistribution(): Evidence[] {
  const rows = change('account-login', { status: 'BLOCKED' }, change('channel-stable', { check: 'channel-preview' }))
  return change('model-account', { status: 'BLOCKED' }, rows).concat(change('channel-stable', { check: 'key-required' })
    .filter(row => row.check === 'key-required'))
}

it('allows both model paths with full distribution and native coverage', () => {
  expect(qualify(allLive())).toBe('stable')
  expect(qualify(change('git-clone', { check: 'git-snapshot' }))).toBe('stable')
})

it('allows a disclosed key preview only with a preview identity and an explicit account gap', () => {
  const rows = keyOnlyWithDistribution()
  expect(qualify(rows)).toBe('key-preview')
  for (const check of ['key-required', 'channel-preview', 'account-login', 'model-account', 'release-verified', 'domestic-file-1']) {
    expect(qualify(rows.filter(row => row.check !== check))).toBe('local')
  }
  expect(qualify(change('model-account', { status: 'PASS' }, rows))).toBe('local')
  expect(qualify(change('key-required', { kind: 'fixture' }, rows))).not.toBe('key-preview')
})

it.each(['account-login', 'release-verified', 'browser-install', 'domestic-file-1', 'domestic-file-2', 'channel-stable', 'model-key', 'model-account'])(
  'limits a missing %s to local', (check) => {
    expect(qualify(allLive().filter(row => row.check !== check))).toBe('local')
    expect(qualify(change(check, { kind: 'fixture' }))).not.toBe('stable')
  },
)

it('prevents prereleases, mixed identities and signed previews from qualifying as stable', () => {
  expect(qualify(allLive().map(row => ({ ...row, build: '1.0.0-rc.1' })))).not.toBe('stable')
  expect(qualify(change('channel-stable', { check: 'channel-preview' }))).toBe('local')
  const disclosures = keyOnlyWithDistribution().filter(row => row.check === 'key-required')
  expect(qualify([...allLive(), ...disclosures])).not.toBe('stable')
  expect(qualify(allLive().map(row => row.platform === platforms[0] && row.check === 'channel-stable'
    ? { ...row, check: 'channel-preview' } : row))).not.toBe('stable')
})

it.each(['clean-machine', 'offline-start', 'packaged-chat', 'xlsx-42', 'video-20mb', 'no-billing-switch',
  'auth-failure', 'resume-session', 'wrong-architecture', 'uninstall', 'node-import', 'git-clone', 'rollback', 'originals', 'bad-manifest'])(
  'blocks a missing or failed core check on one OS: %s', (check) => {
    const rows = allLive().filter(row => row.platform !== platforms[0] || row.check !== check)
    expect(qualify(rows)).toBe('blocked')
    expect(qualify(change(check, { status: 'FAIL' }))).toBe('blocked')
  },
)

it('refuses to pool version, architecture, OS, hash or duplicate observations', () => {
  const rows = allLive()
  const first = rows[0]!
  for (const value of [{ build: '1.0.1' }, { build: '' }, { artifactHash: 'c'.repeat(64) }, { artifactHash: '' },
    { platform: 'macos-14-x64@14.7' }, { platform: 'windows-10-22h2-x64@19045.2000' }]) {
    expect(qualify([{ ...first, ...value }, ...rows.slice(1)])).toBe('blocked')
  }
  expect(qualify([...rows, { ...first, status: 'BLOCKED' }])).toBe('blocked')
  expect(qualify([...rows, { ...first, check: 'unknown' }])).toBe('blocked')
  expect(qualify(rows.map(row => ({ ...row, artifactHash: 'a'.repeat(64) })))).toBe('blocked')
  expect(qualify(rows.map(row => row.platform === platforms[1] ? { ...row, artifactHash: 'c'.repeat(64) } : row))).toBe('blocked')
  expect(qualify(rows.map(row => row.platform === platforms[2] ? { ...row, build: '1.0.1' } : row))).toBe('blocked')
  expect(qualify(rows.filter(row => row.platform !== platforms[1]))).toBe('blocked')
  expect(qualify(rows.filter(row => row.platform.startsWith('macos')))).toBe('blocked')
  expect(qualify([])).toBe('blocked')
})

it('requires a real model path and actual core tasks on every OS', () => {
  expect(qualify(allLive().map(row => ({ ...row, kind: 'fixture' })))).toBe('blocked')
  expect(qualify(change('video-20mb', { kind: 'fixture' }))).toBe('blocked')
  expect(qualify(change('model-account', { kind: 'native' }, change('model-key', { kind: 'fixture' })))).toBe('blocked')
})

function temporaryDirectory() {
  const root = mkdtempSync(join(tmpdir(), 'community-qualify-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  return root
}

function cli(rows: unknown) {
  const file = join(temporaryDirectory(), 'evidence.json')
  writeFileSync(file, JSON.stringify(rows))
  return spawnSync(process.execPath, ['--import', 'tsx/esm', 'scripts/community/qualify.ts', '--input', file], { encoding: 'utf8' })
}

it('exits zero only for stable and reports per-OS gaps without printing invalid inputs', () => {
  expect(cli(allLive()).status).toBe(0)
  expect(cli(keyOnlyWithDistribution()).status).toBe(1)
  expect(cli(change('release-verified', { status: 'BLOCKED' })).status).toBe(1)
  const partial = cli(allLive().filter(row => row.platform !== platforms[1]))
  expect(partial.status).toBe(1)
  const report = JSON.parse(partial.stdout) as { platforms: Record<string, { missing: string[] }> }
  expect(report).toMatchObject({ status: 'blocked', platforms: {
    'macos-14-arm64': { status: 'stable', build: '1.0.0', artifactHash: 'a'.repeat(64) }, 'windows-11-x64': { status: 'blocked' },
  } })
  expect(report.platforms['windows-11-x64']?.missing).toContain('model-key')
  const invalid = cli([...allLive(), { cookie: 'private-example' }])
  expect(invalid.status).toBe(1)
  expect(invalid.stdout + invalid.stderr).not.toContain('private-example')
})

it('rejects a mismatched installer digest before opening the package or starting Desktop', () => {
  const path = join(temporaryDirectory(), process.platform === 'win32' ? 'dsh-community-preview-1.0.0-win-x64.exe' : 'dsh-community-preview-1.0.0-mac-arm64.dmg')
  writeFileSync(path, 'inert test file')
  const result = spawnSync(process.execPath, ['apps/desktop/tests/packaged-chat/community.mjs', '--artifact', path, '--sha256', 'a'.repeat(64)], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('SHA-256')
  expect(result.stderr).not.toContain(path)
})

it('rejects a matching digest for a foreign product without running the payload', () => {
  const path = join(temporaryDirectory(), process.platform === 'win32' ? 'other.exe' : 'other.dmg')
  const contents = 'synthetic foreign package'
  writeFileSync(path, contents)
  const hash = createHash('sha256').update(contents).digest('hex')
  const result = spawnSync(process.execPath, ['apps/desktop/tests/packaged-chat/community.mjs', '--artifact', path, '--sha256', hash], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('check native platform and community installer')
  expect(result.stderr).not.toContain(path)
})
