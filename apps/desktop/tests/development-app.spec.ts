/** Cold-start launcher preserves workspace paths without evaluating shell syntax. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { COMMUNITY_PREVIEW_APP_ID, communityIdentity } from '../src/community.ts'
import { developmentLauncher, prepareCommunityDevelopmentEntry } from '../scripts/development-app.ts'

it.skipIf(process.platform === 'win32')('passes literal workspace paths and cold-start settings to Electron', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-development-app-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const bundle = join(root, "Harness ' $(false).app")
  const binary = join(bundle, 'Contents', 'MacOS', 'Electron')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$DSH_HOME" "$DSH_DESKTOP_DEV_APP" "$DSH_DESKTOP_OPEN_DEVTOOLS" "$@"\n', { mode: 0o755 })
  const launcher = join(root, 'launcher')
  const home = join(root, "home ' $(false)")
  writeFileSync(launcher, developmentLauncher({ electron: binary, appRoot: root, directory: root,
    home, userData: join(root, 'browser data'), mainPort: 9229, rendererPort: 9222, hostPort: 9230, openDevtools: '0' }, bundle))
  const result = execFileSync('/bin/sh', [launcher, '--test-launch-argument'], { encoding: 'utf8' })
  expect(result.trimEnd().split('\n')).toEqual([home, '1', '0', '--inspect=127.0.0.1:9229',
    '--remote-debugging-port=9222', `--user-data-dir=${join(root, 'browser data')}`, root, '--test-launch-argument'])
})

it('creates a preview entry alongside the application without changing the workspace manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-development-preview-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const original = JSON.stringify({ name: 'dsh-desktop', version: '0.4.0-rc.1', main: 'lib/main.js' })
  writeFileSync(join(root, 'package.json'), original)
  const entry = prepareCommunityDevelopmentEntry(root, join(root, 'build files'), communityIdentity(COMMUNITY_PREVIEW_APP_ID)!)
  const manifest: unknown = JSON.parse(readFileSync(join(entry, 'package.json'), 'utf8'))
  if (typeof manifest !== 'object' || manifest === null || !('main' in manifest) || typeof manifest.main !== 'string') {
    throw new Error('Expected a preview manifest with a main entry')
  }
  expect(manifest).toMatchObject({ name: 'dsh-community-preview', version: '0.4.0-rc.1', dshDesktopAppId: COMMUNITY_PREVIEW_APP_ID })
  expect(resolve(entry, manifest.main)).toBe(join(root, 'lib', 'main.js'))
  expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(original)
})
