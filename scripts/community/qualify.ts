/** Classify one community build from redacted per-machine acceptance records. */
import { readFile } from 'node:fs/promises'
import { prerelease, valid } from 'semver'
import { z } from 'zod'

const evidence = z.strictObject({
  platform: z.string(), build: z.string(), artifactHash: z.string().regex(/^[a-f0-9]{64}$/u), check: z.string(),
  status: z.enum(['PASS', 'FAIL', 'BLOCKED']), kind: z.enum(['fixture', 'native', 'live']),
})

/** One observation for a version, native OS release and installer SHA-256. */
export type Evidence = z.infer<typeof evidence>
type Status = 'blocked' | 'local' | 'key-preview' | 'stable'

const systems = {
  'windows-10-22h2-x64': /^19045\.\d+$/u,
  'windows-11-x64': /^(?:2[2-9]\d{3}|[3-9]\d{4})\.\d+$/u,
  'macos-14-arm64': /^14\.\d+(?:\.\d+)?$/u,
  'macos-current-arm64': /^(?:1[5-9]|[2-9]\d)\.\d+(?:\.\d+)?$/u,
}
const native = ['clean-machine', 'offline-start', 'relaunch', 'sign-out', 'no-billing-switch', 'repeat-offline', 'originals',
  'offline-import', 'permission-denied', 'resume-session', 'unavailable-tools', 'coexistence', 'profile-isolation', 'upgrade',
  'rollback', 'uninstall']
const live = ['xlsx-42', 'video-20mb', 'public-file', 'python-import', 'node-import']
const recovery = ['auth-failure', 'revoked', 'insufficient-funds', 'timeout', 'rate-limit', 'disk-full', 'cancel-restart', 'bad-manifest',
  'source-html', 'wrong-hash', 'wrong-architecture', 'concurrent', 'interruption', 'persistent-shell']
const installation = ['browser-install', 'release-verified']
const downloads = ['domestic-file-1', 'domestic-file-2']
const checks = new Set([...native, ...live, ...recovery, ...installation, ...downloads, 'git-clone', 'git-snapshot',
  'packaged-chat', 'account-login', 'model-account', 'model-key', 'channel-stable', 'channel-preview', 'key-required'])

function platformReport(rows: readonly Evidence[]) {
  const results = new Map(rows.map(row => [row.check, row]))
  const passed = (check: string, kind?: Evidence['kind']) => {
    const row = results.get(check)
    return row?.status === 'PASS' && (kind === undefined || row.kind === kind)
  }
  const missing = [
    ...native.filter(check => !passed(check, 'native')),
    ...live.filter(check => !passed(check, 'live')),
    ...recovery.filter(check => !passed(check)),
  ]
  if (!passed('packaged-chat', 'fixture')) missing.push('packaged-chat')
  if (!passed('git-clone', 'live') && !passed('git-snapshot', 'live')) missing.push('git-clone or git-snapshot')
  const login = passed('account-login', 'live')
  const account = login && passed('model-account', 'live')
  const key = passed('model-key', 'live')
  const blocked = missing.length > 0 || (!account && !key)
  const distribution = [
    ...installation.filter(check => !passed(check, 'native')),
    ...downloads.filter(check => !passed(check, 'live')),
  ]
  missing.push(...distribution)
  if (!login) missing.push('account-login')
  if (!passed('model-account', 'live')) missing.push('model-account')
  if (!key) missing.push('model-key')
  if (!passed('channel-stable', 'native')) missing.push('channel-stable')
  const first = rows[0]
  if (first && prerelease(first.build)) missing.push('non-prerelease version')
  const preview = passed('channel-preview', 'native')
  const accountUnavailable = ['account-login', 'model-account'].every((check) => {
    const result = results.get(check)
    return result?.kind === 'live' && result.status === 'BLOCKED'
  })
  if (passed('key-required') && !preview) missing.push('remove key-only restriction')
  const invalid = results.size !== rows.length || new Set(rows.map(row => row.platform)).size > 1
    || new Set(rows.map(row => row.build)).size > 1 || new Set(rows.map(row => row.artifactHash)).size > 1
    || (results.has('channel-stable') && results.has('channel-preview'))
  if (invalid) missing.push('one result per check, OS version, channel, build and installer')
  let status: Status = 'local'
  if (blocked || invalid) status = 'blocked'
  else if (missing.length === 0) status = 'stable'
  else if (preview && distribution.length === 0 && key && accountUnavailable && passed('key-required', 'native')) status = 'key-preview'
  if (preview && !account && !passed('key-required', 'native')) missing.push('key-required')
  if (invalid) return { status, missing }
  return { status, missing, platform: first?.platform, build: first?.build, artifactHash: first?.artifactHash }
}

function report(input: unknown) {
  const parsed = evidence.array().safeParse(input)
  const rows = parsed.success ? parsed.data : []
  const invalid = !parsed.success || rows.some(row => !checks.has(row.check) || valid(row.build) !== row.build
    || !Object.entries(systems).some(([name, version]) =>
      row.platform.startsWith(name + '@') && version.test(row.platform.slice(name.length + 1))))
  if (invalid) return { status: 'blocked' as const, missing: ['valid evidence rows, OS versions, checks, builds and SHA-256 values'] }

  const platforms = Object.fromEntries(Object.keys(systems).map(name => [
    name, platformReport(rows.filter(row => row.platform.startsWith(name + '@'))),
  ]))
  const hashes = (os: string) => new Set(rows.filter(row => row.platform.startsWith(os)).map(row => row.artifactHash))
  const windows = hashes('windows')
  const mac = hashes('macos')
  const missing = []
  if (new Set(rows.map(row => row.build)).size !== 1) missing.push('one release version')
  if (windows.size !== 1 || mac.size !== 1 || [...windows].some(hash => mac.has(hash))) missing.push('one distinct SHA-256 per target')
  if (new Set(rows.filter(row => row.check.startsWith('channel-')).map(row => row.check)).size > 1) missing.push('one release channel')
  const states = Object.values(platforms).map(result => result.status)
  let status: Status = 'local'
  if (missing.length || states.includes('blocked')) status = 'blocked'
  else if (states.every(state => state === 'stable')) status = 'stable'
  else if (states.every(state => state === 'key-preview')) status = 'key-preview'
  return { status, missing, platforms }
}

/**
 * @param rows - Manually reviewed observations for one build. Do not combine different reruns.
 * @returns The highest supported status across all four OS releases. Only stable passes the release check.
 */
export function qualify(rows: readonly Evidence[]): Status {
  return report(rows).status
}

if (import.meta.main) {
  try {
    const file = process.argv[3]
    if (process.argv.length !== 4 || process.argv[2] !== '--input' || !file) throw new Error('Missing input')
    const result = report(JSON.parse(await readFile(file, 'utf8')))
    console.log(JSON.stringify(result))
    if (result.status !== 'stable') process.exitCode = 1
  } catch (_invalidInput) {
    console.error(JSON.stringify({ status: 'blocked', missing: ['supply --input with a readable JSON array'] }))
    process.exitCode = 1
  }
}
