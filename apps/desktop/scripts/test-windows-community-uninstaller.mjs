/** Compile and run native community cleanup without installing any real application associations. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { readInstallerLocales, renderInstallerStrings } from './installer-locales.mjs'

if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
  throw new Error('Community uninstaller checks require Windows x64 or ARM64')
}
const execute = promisify(execFile)
const require = createRequire(import.meta.url)
const { getMakeNsisPath } = require('app-builder-lib/out/toolsets/windows.js')
const app = fileURLToPath(new URL('..', import.meta.url))
const id = randomUUID()
const uninstallSource = join(app, 'installer', 'uninstall.nsh')
const uninstall = await readFile(uninstallSource, 'utf8')
const withoutDefaults = uninstall.replace(/^!define \/ifndef DSH_(?:ROAMING|LOCAL)_DATA_ROOT .*$/gmu, '')
if (/\$(?:LOCAL)?APPDATA\b/iu.test(withoutDefaults)) throw new Error('Community uninstall fixture requires redirected data roots')
const fixture = await mkdtemp(join(tmpdir(), 'dsh-community-uninstall-'))
const output = join(fixture, 'installer-ui')
const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const powershellOptions = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']
const options = { windowsHide: true }
try {
  await execute(powershell, [...powershellOptions, join(app, 'scripts', 'prepare-windows-installer.ps1'),
    '-OutputDirectory', output, '-CompileProgressOnly'], options)
  await writeFile(join(output, 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')
  const compiler = await getMakeNsisPath()
  await execute(compiler.path, ['/V2', `/DFIXTURE_DATA=${fixture}`, `/DFIXTURE_ID=${id}`,
    `/DFIXTURE_REGISTRY=Software\\DSHUninstallTests\\${id}`, `/DINSTALLER_BUILD_DIR=${output}`,
    `/DUNINSTALL_SOURCE=${uninstallSource}`,
    join(app, 'tests', 'fixtures', 'community-uninstall.nsi')], { ...options, env: { ...process.env, ...compiler.env } })
  const result = await execute(powershell, [...powershellOptions, join(app, 'tests', 'windows-community-uninstall.ps1'),
    '-FixtureData', fixture, '-FixtureId', id], options)
  process.stdout.write(result.stdout)
} finally {
  await rm(fixture, { recursive: true, force: true })
}
