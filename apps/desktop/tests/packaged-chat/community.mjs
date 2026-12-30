/** Local-only community conversation check. Run in a disposable graphical session with external networking off. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { machine, tmpdir, userInfo } from 'node:os'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { communityIdentity, communityPaths } from '../../src/community.ts'
import { openInstaller } from '../../../../scripts/community/release-native.ts'

const windows = process.platform === 'win32'
const cleanup = new AsyncDisposableStack()
let stage = 'supply --artifact <absolute local installer> --sha256 <64 hex digits>'

async function localPackage(directory) {
  const { values: { artifact, sha256 } } = parseArgs({ options: { artifact: { type: 'string' }, sha256: { type: 'string' } } })
  if (!artifact || !isAbsolute(artifact) || !sha256 || !/^[a-f0-9]{64}$/iu.test(sha256)
    || !(await lstat(artifact)).isFile()) throw new Error('Invalid local input')
  stage = 'verify installer SHA-256'
  const file = join(directory, basename(artifact))
  await copyFile(artifact, file, constants.COPYFILE_EXCL)
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  if (digest.digest('hex') !== sha256.toLowerCase()) throw new Error('Digest mismatch')

  stage = 'check native platform and community installer'
  const format = windows ? 'exe' : 'dmg'
  const supported = windows ? process.arch === 'x64' && machine() === 'x86_64'
    : process.platform === 'darwin' && process.arch === 'arm64' && machine() === 'arm64'
  if (!supported || extname(file) !== '.' + format) throw new Error('Unsupported installer')
  const { inspectRelease } = await import('../../../../scripts/community/release-check.ts')
  const release = await inspectRelease(file)
  const identity = communityIdentity(release.appId)
  if (!identity || release.trust === 'blocked' || release.sha256 !== sha256.toLowerCase()) throw new Error('Inspection failed')
  stage = 'open checked installer without installation'
  const payload = await openInstaller(file, format, identity, release.version)
  cleanup.defer(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await payload[Symbol.asyncDispose]()
        return
      } catch (error) {
        if (windows || attempt === 3) throw error
        await delay(1000)
      }
    }
  })
  return { identity, release, executablePath: payload.executable }
}

async function profile(directory, channel, baseURL) {
  const temp = join(directory, 'temp')
  await mkdir(temp)
  const env = {
    HOME: directory, TMPDIR: temp, USER: 'localtest', LANG: 'zh_CN.UTF-8', DSH_TELEMETRY_DISABLED: '1',
    DSH_DESKTOP_OPEN_DEVTOOLS: '0', DEEPSEEK_BASE_URL: baseURL,
  }
  let appData = join(directory, 'Library/Application Support')
  if (windows) {
    // Known folders belong to the Windows account even when USERPROFILE and APPDATA are overridden.
    if (process.env.DSH_DISPOSABLE_WINDOWS_ACCOUNT !== '1' || !/^(dsh-smoke|WDAGUtilityAccount)$/iu.test(userInfo().username)) {
      throw new Error('Disposable graphical account required')
    }
    const system = process.env.SystemRoot
    const system32 = join(system, 'System32')
    appData = execFileSync(join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command', '[Environment]::GetFolderPath("ApplicationData")',
    ], { env: { SystemRoot: system, TEMP: temp }, timeout: 10_000, encoding: 'utf8' }).trim()
    if (appData !== join(userInfo().homedir, 'AppData/Roaming') || await realpath(appData) !== appData) throw new Error('Redirected profile')
    // Exclusive creation rejects an existing community profile. Discard the VM after the run.
    await mkdir(join(appData, 'DSHCommunity'))
    Object.assign(env, {
      SystemRoot: system, WINDIR: system, PATH: system32 + ';' + system, USERPROFILE: directory,
      APPDATA: appData, LOCALAPPDATA: join(directory, 'Local'), TEMP: temp, TMP: temp,
    })
  } else {
    Object.assign(env, { CFFIXED_USER_HOME: directory, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' })
    await writeFile(join(directory, '.zprofile'), 'export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n', { flag: 'wx', mode: 0o600 })
  }
  const paths = communityPaths(appData, channel)
  await mkdir(paths.home, { recursive: true })
  await writeFile(join(paths.home, '.env'), 'DEEPSEEK_BASE_URL=' + baseURL + '\n', { flag: 'wx', mode: 0o600 })
  return { paths, env }
}

async function confirmWelcome(app, paths, key) {
  await app.firstWindow({ timeout: 30_000 })
  const current = await app.evaluate(({ app }) => ({
    profile: app.getPath('userData'), logs: app.getPath('logs'), home: process.env.DSH_HOME, session: app.getPath('sessionData'),
  }))
  // macOS can return /var/... for a profile created under /private/var/....
  if (await realpath(current.home) !== paths.home || await realpath(current.profile) !== paths.userData
    || await realpath(current.session) !== paths.userData || await realpath(dirname(current.logs)) !== paths.userData
    || basename(current.logs) !== 'logs') throw new Error('Unexpected data paths')
  stage = 'select API Key on an empty welcome screen'
  const deadline = Date.now() + 30_000
  let page
  while (!page && Date.now() < deadline) {
    page = app.windows().find(window => !window.isClosed() && window.url().startsWith('file:')
      && new URL(window.url()).pathname.endsWith('/welcome.html'))
    if (!page) await delay(200)
  }
  if (!page) throw new Error('Welcome window unavailable')
  page.setDefaultTimeout(15_000)
  await page.locator('#sign-in').waitFor()
  await page.locator('#api-key').click()
  const input = page.locator('#key-input')
  await input.waitFor()
  const save = page.locator('#save-key')
  if (await input.getAttribute('type') !== 'password' || await input.inputValue() !== '' || !await save.isDisabled()) {
    throw new Error('Unexpected API Key state')
  }
  await input.fill(key)
  await Promise.all([page.waitForEvent('close', { timeout: 30_000 }), save.click()])
}

async function main() {
  const directory = await mkdtemp(join(await realpath(tmpdir()), '社区 会话-'))
  cleanup.defer(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const { identity, release, executablePath } = await localPackage(directory)
  stage = 'start loopback mock with built workspace packages'
  const { startMockLlmServer } = await import('@deepseek-ai/dsh-llm-mock-server')
  const { _electron } = await import('playwright')
  const { verifyConversation } = await import('./smoke.mjs')
  const marker = randomUUID()
  const nonce = randomUUID()
  const key = 'dsh-smoke-' + nonce
  const prompt = 'Desktop smoke request ' + marker
  const reply = 'Desktop smoke response ' + marker
  const mock = await startMockLlmServer({ host: '127.0.0.1', apiKey: key, sequence: ['success'], repeatLast: true, successText: reply })
  cleanup.defer(() => mock.close())
  stage = 'prepare disposable graphical account and empty profile'
  const { paths, env } = await profile(directory, identity.channel, mock.baseURL)
  stage = 'launch packaged Desktop and verify isolated paths'
  const app = await _electron.launch({
    executablePath, cwd: directory, env, timeout: 30_000,
    args: ['--dsh-community-smoke=' + new URL(mock.baseURL).port + '.' + nonce, '--user-data-dir=' + join(directory, 'probe'), '--disable-background-networking', '--use-mock-keychain',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
  })
  const child = app.process()
  cleanup.defer(async () => {
    const closed = app.close()
    const stopped = await Promise.race([closed.then(() => true), delay(10_000, false, { ref: false })])
    if (!stopped && child.exitCode === null && child.signalCode === null) {
      if (windows) {
        execFileSync(join(env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
          env, stdio: 'ignore', timeout: 10_000,
        })
      } else child.kill('SIGKILL')
    }
    await closed
  })
  await confirmWelcome(app, paths, key)
  const browser = { isConnected: () => child.exitCode === null && child.signalCode === null, contexts: () => [app.context()] }
  await verifyConversation(browser, mock, prompt, reply, undefined, {}, name => { stage = name }, new WeakMap())
  return { status: 'PASS', check: 'packaged-chat', kind: 'fixture', target: release.target, channel: identity.channel,
    build: release.version, artifactHash: release.sha256 }
}

try {
  const result = await main().finally(async () => {
    const previous = stage
    stage = 'close Desktop and remove temporary profile and installer'
    await cleanup.disposeAsync()
    stage = previous
  })
  console.log(JSON.stringify(result))
} catch (_smokeFailure) {
  // Playwright and OS errors can contain private paths, window contents and environment values.
  console.error('FAIL packaged-chat: ' + stage)
  process.exitCode = 1
}
