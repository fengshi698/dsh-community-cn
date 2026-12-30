/** Workspace runtime preparation shared by tools and other Loader plugins. */

import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/index.ts'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fs>()
  return { ...actual, cp: vi.fn(actual.cp) }
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

async function boot(useInPlace = false) {
  const temp = await fs.mkdtemp(join(tmpdir(), 'dsh-shared-runtime-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await fs.rm(temp, { recursive: true, force: true })
  })
  const source = join(temp, 'payload')
  const root = join(temp, 'installation')
  const manifest = JSON.stringify({
    desktopVersion: '1.0.0', platform: process.platform, arch: process.arch,
    python: '3.12.14', pythonPackages: { openpyxl: '3.1.5' },
  })
  const python = process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3']
  const pythonPackages = process.platform === 'win32' ? ['Lib'] : ['lib', 'python3.12']
  const sourcePython = join(source, 'dependencies', 'python', ...python)
  await fs.mkdir(dirname(sourcePython), { recursive: true })
  await fs.writeFile(sourcePython, 'bundled interpreter')
  await fs.mkdir(join(source, 'dependencies', 'python', ...pythonPackages, 'site-packages'), { recursive: true })
  const metadata = join(source, 'runtime.json')
  await fs.writeFile(metadata, manifest)

  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(Loader).await()
  ctx.loader.builtins.dependencies = plugin
  const id = await ctx.loader.create({
    name: 'cordis:dependencies', config: useInPlace ? { source } : { source, root },
  })
  await ctx.loader.await()
  const entry = ctx.loader.resolve(id)
  await entry.fiber!.await()
  const execute = () => executeToolFixture(ctx, {
    name: 'load_workspace_dependencies', arguments: {},
    callId: brandString<ToolCallId>('dependencies'), signal: new AbortController().signal,
  })
  return { ctx, entry, execute, root, python: join(root, 'dependencies', 'python', ...python), sourcePython, metadata, manifest }
}

it('shares one offline installation between a tool call and a second consumer', async () => {
  const network = vi.fn(() => Promise.reject(new Error('network unavailable')))
  vi.stubGlobal('fetch', network)
  const { ctx, execute, root, python } = await boot()
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  const runtime = ctx.get('workspaceRuntime')
  expect(runtime).toBeDefined()
  const [paths, result] = await Promise.all([runtime!.ensure(), execute()])
  expect(result.isError).toBe(false)
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(paths, undefined, 2) }])
  expect(paths.python).toBe(python)
  expect(await fs.readFile(paths.python, 'utf8')).toBe('bundled interpreter')
  expect(await runtime!.ensure()).toBe(paths)
  expect(vi.mocked(fs.cp)).toHaveBeenCalledTimes(1)
  expect(network).not.toHaveBeenCalled()
})

it('retries a failed preparation in place when the carrier becomes usable', async () => {
  const { ctx, sourcePython, metadata, manifest } = await boot(true)
  const runtime = ctx.get('workspaceRuntime')
  expect(runtime).toBeDefined()
  await fs.rm(metadata)
  const first = runtime!.ensure()
  const second = runtime!.ensure()
  expect(first).toBe(second)
  await expect(first).rejects.toMatchObject({ code: 'WORKSPACE_DEPENDENCY_INVALID_PAYLOAD' })
  await fs.writeFile(metadata, manifest)
  expect((await runtime!.ensure()).python).toBe(sourcePython)
  expect(vi.mocked(fs.cp)).not.toHaveBeenCalled()
})

it('waits for preparation started by a service consumer before removing the Loader row', async () => {
  const { ctx, entry, root, python } = await boot()
  const runtime = ctx.get('workspaceRuntime')
  expect(runtime).toBeDefined()
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  vi.mocked(fs.cp).mockImplementationOnce(async (...args) => {
    started.resolve(undefined)
    await release.promise
    await actual.cp(...args)
  })
  const prepared = runtime!.ensure()
  try {
    await started.promise
    let disposed = false
    const disposal = entry.fiber!.dispose().then(() => { disposed = true })
    await setImmediate()
    expect(disposed).toBe(false)
    release.resolve(undefined)
    await disposal
    expect(ctx.get('workspaceRuntime')).toBeUndefined()
    expect(ctx.tools.get('load_workspace_dependencies')).toBeUndefined()
    await expect(runtime!.ensure()).rejects.toMatchObject({ code: 'WORKSPACE_DEPENDENCY_PREPARATION_FAILED' })
    await expect(prepared).resolves.toMatchObject({ python })
    await expect(fs.stat(join(root, 'runtime.json'))).resolves.toBeDefined()
  } finally {
    release.resolve(undefined)
    await prepared
  }
})
