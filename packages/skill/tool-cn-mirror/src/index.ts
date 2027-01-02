/** Community Desktop's local, Session-authorized tool preparation plugin. */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool, ToolContextUnavailableError, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { LOCAL_FETCH_PROVIDER_ID } from '@deepseek-ai/dsh-web-fetch-http'
import Schema from '@deepseek-ai/schemastery'
import { enabledTools } from './capabilities.ts'
import {
  activeCatalog,
  refreshCatalog,
  publicFileConfig,
  publicMirrorConfig,
  selectPublicCatalog,
  toolId,
  type PublicFileRecord,
} from './catalog.ts'
import { doctorTool } from './diagnostic.ts'
import { EcosystemRouter } from './ecosystems.ts'
import { createStage, stageConfig, type StageConfig } from './extract.ts'
import { createPublicCloner, githubCloneTool } from './git.ts'
import { createPublicFileSaver, githubDownloadTool } from './github-download.ts'
import { installHooks, prepareName } from './hooks.ts'
import { createLocalBinaryInstaller } from './lark-cli.ts'
import { lockedFileConfig, selectLockedFiles, type LockedFile } from './locked-files.ts'
import { createNodeInstaller, npmInstallName, npmInstallTool } from './node.ts'
import { createStdioMcpLauncher } from './mcp.ts'
import { npmFileConfig, selectNpmFiles } from './npm-lock.ts'
import { createPythonInstaller, pipInstallTool } from './python.ts'
import { PackageRouter } from './packages.ts'
import { createPublicGithubRoute, PUBLIC_GITHUB_MIRRORS } from './public-github.ts'
import { PublicResources } from './public-resources.ts'
import { createToolStore, type ToolStore } from './prepare.ts'
import { installShellResolver } from './shell.ts'
import { invocation } from './resolve.ts'
import { bindSessionRun, runConfig, type RunConfig } from './run.ts'
import { createLocalTerminalEnv } from './terminal.ts'
import type { Envelope, NpmFile, Progress, Ready, Target, ToolId } from './types.ts'
import { createTransport, downloadConfig, type DownloadConfig } from './transport.ts'
import { createVideoCompressor, videoConfig, videoName, type VideoConfig } from './video.ts'
import { CommunityHttpFetchProvider } from './web-fetch.ts'

export type { Asset, Catalog, Envelope, Progress, Ready, Source, Target, ToolId } from './types.ts'
export type { Download, DownloadConfig, Transport } from './transport.ts'
export { createPublicGithubRoute, PUBLIC_GITHUB_MIRRORS } from './public-github.ts'
export { CommunityHttpFetchProvider } from './web-fetch.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Platform selected by the native community Desktop launcher. */
    communityToolTarget?: Target
  }
}

/** Loader identity of the private community plugin. */
export const name = 'tool-cn-mirror'
/** The Host registers tools available to local Agent Sessions. */
export const inject = ['tools', 'sandboxPolicy']

/** Per-Host limits for local managed tools. */
export interface Config {
  /** Anonymous HTTPS transfer limits and mirror cooldown. */
  download: DownloadConfig
  /** Archive entry count and expanded size limits. */
  stage: StageConfig
  /** Per-process timeout, termination grace period, and captured output limit. */
  run: RunConfig
  /** Limits for workspace video compression. */
  video: VideoConfig
  /** Integrate with the existing shell tools without adding separate model-facing commands. */
  shellOnly: boolean
  /** Additional exact public GitHub file pins from trusted Host records. */
  publicFiles: PublicFileRecord[]
  /** Additional wheel pins from independent public PyPI records. */
  publicPythonWheels: LockedFile[]
  /** Additional npm pins from independent public npm release records. */
  publicNpmTarballs: NpmFile[]
  /** Optional release-signed GitHub mirror routes. */
  publicMirrorManifest: Envelope | null
}

/** Validate Host limits before registering any tool. */
export const Config = Schema.object({
  download: downloadConfig.default({}),
  stage: stageConfig.default({}),
  run: runConfig.default({}),
  video: videoConfig.default({}),
  shellOnly: Schema.boolean().default(false),
  publicFiles: Schema.array(publicFileConfig).default([]),
  publicPythonWheels: Schema.array(lockedFileConfig).default([]),
  publicNpmTarballs: Schema.array(npmFileConfig).default([]),
  publicMirrorManifest: Schema.union([publicMirrorConfig, Schema.const(null)]).default(null),
})

/**
 * Register local tool preparation for a community Desktop Host.
 * @param ctx - Loader context with a launcher-owned profile and platform.
 * @param config - Validated download, extraction and process budgets.
 */
export function apply(ctx: Context, config: Config): void {
  const profile = ctx.get('profileContext')
  if (profile?.name !== 'desktop') return
  const target = ctx.get('communityToolTarget')
  const hasBinaryTarget = Boolean(target && enabledTools(target).length > 0)
  if (!hasBinaryTarget && !ctx.get('communityMirrorEnabled')) return

  const transport = createTransport(join(profile.home, 'tool-downloads'), config.download)
  let store: ToolStore | undefined
  let sessionRun: ReturnType<typeof bindSessionRun> | undefined
  if (hasBinaryTarget && target) {
    const catalog = activeCatalog(profile.home, target)
    ctx.effect(() => {
      const controller = new AbortController()
      const refresh = refreshCatalog(profile.home, target, controller.signal)
      return async () => { controller.abort(); await refresh }
    }, 'community tool catalog refresh')
    const activeStore = createToolStore({ home: profile.home, target, catalog, stage: createStage(config.stage), transport })
    store = activeStore
    ctx.effect(() => () => activeStore.close(), 'community managed tool store')
    sessionRun = bindSessionRun(ctx, config.run, exe => activeStore.isApprovedExecutable(exe), activeStore.launchEnvironment)
  }

  const prepare = (id: ToolId, exec: ToolExecution, notify: (progress: Progress) => void = () => undefined): Promise<Ready> => {
    if (!store || !sessionRun) {
      return Promise.reject(new HarnessError(`No managed binary catalog for ${id} on this platform.`, 'MANAGED_TOOL_UNAVAILABLE'))
    }
    return store.prepare({ id, signal: exec.signal, notify }, sessionRun(exec))
  }

  const github = selectPublicCatalog(config.publicFiles, config.publicMirrorManifest ?? undefined)
  const publicGithub = createPublicGithubRoute(
    store,
    sessionRun ? (signal => sessionRun({ signal })) : undefined,
    config.download.healthWindowMs,
  )
  const packageRouter = new PackageRouter(config.download)
  const ecosystemRouter = new EcosystemRouter(config.download)
  ctx.provide('publicGithub', publicGithub)
  ctx.provide('stdioMcpLaunch', createStdioMcpLauncher(packageRouter, () => ctx.get('workspaceRuntime')))
  ctx.provide('localBinaryInstall', createLocalBinaryInstaller(() => publicGithub))
  ctx.provide('localTerminalEnv', createLocalTerminalEnv({
    store,
    publicGithub,
    packages: packageRouter,
    ecosystems: ecosystemRouter,
    runtime: () => ctx.get('workspaceRuntime'),
  }))
  ctx.inject(['web'], (webCtx) => {
    if (!webCtx.web.listProviders().fetch.some(provider => provider.id === LOCAL_FETCH_PROVIDER_ID)) {
      webCtx.web.registerFetchProvider(new CommunityHttpFetchProvider(() => publicGithub))
    }
  })

  if (config.shellOnly || !store || !sessionRun || !target) {
    const resources = new PublicResources(transport, github, config.download, PUBLIC_GITHUB_MIRRORS)
    ctx.provide('publicArchive', (url, signal) => resources.skill(url, signal))
    installShellResolver(ctx, prepare, {
      ...(store ? { current: (id: ToolId) => store.current(id) } : {}),
      resources,
      packages: packageRouter,
      ecosystems: ecosystemRouter,
      publicGithub,
      connectTimeoutMs: config.download.connectTimeoutMs,
    })
    return
  }

  const catalog = activeCatalog(profile.home, target)
  const publicWorkspace = (exec: ToolExecution) => {
    const { mode, workspaceRoot } = hooks.permission(exec)
    const fs = ctx.get('fs')
    if (!fs) throw new ToolContextUnavailableError('Public workspace delivery requires the local Session file service.')
    return { root: workspaceRoot, mode, fs }
  }
  const runtime = () => {
    const service = ctx.get('workspaceRuntime')
    if (!service) throw new ToolContextUnavailableError('The bundled runtime is unavailable in this desktop session.')
    return service
  }
  const isolatedRun = (exec: ToolExecution, exe: string) => bindSessionRun(ctx, config.run, candidate => candidate === exe)(exec, true)
  const python = createPythonInstaller(
    selectLockedFiles(config.publicPythonWheels), transport, publicWorkspace, runtime, isolatedRun,
    config.download.maxAssetBytes, config.stage,
  )
  const node = createNodeInstaller(
    selectNpmFiles(config.publicNpmTarballs), transport, publicWorkspace, runtime, isolatedRun,
    config.download.maxAssetBytes, config.stage,
  )
  const hooks = installHooks(ctx, catalog, store, github, python.review, node.review)
  const compressVideo = createVideoCompressor(config.video, exec => hooks.permission(exec).workspaceRoot, exec => prepare('ffmpeg', exec), sessionRun)
  ctx.inject(['workspaceRuntime'], (runtimeCtx) => {
    if (enabledTools(target).includes(npmInstallName)) runtimeCtx.tools.register(npmInstallTool(hooks.check, node.prepareNode))
    runtimeCtx.tools.register(pipInstallTool(hooks.check, python.preparePython))
  })
  const savePublicFile = createPublicFileSaver(github, transport, publicWorkspace, config.download.maxAssetBytes)
  const clonePublic = createPublicCloner(github, publicWorkspace, (signal, run) => {
    return store.prepare({ id: 'git', signal, notify: () => undefined }, run)
  }, exec => sessionRun(exec, true))
  ctx.tools.register(doctorTool(catalog, transport, github, hooks.check))
  ctx.tools.register(githubDownloadTool(github, hooks.check, savePublicFile))
  ctx.tools.register(githubCloneTool(hooks.check, clonePublic))
  ctx.tools.register(defineTool({
    name: prepareName,
    description: 'Check a local tool and return its absolute executable path. If needed, download and verify FFmpeg, FFprobe or Git. For managed Git use the returned command prefix for HTTPS support. Use the returned path in a new shell call or as the first Python subprocess argument, including in existing sessions. Do not repeat effects from earlier commands.',
    parameters: { id: { type: 'string', enum: toolId.options, required: true } },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, description: 'False when no compatible installation or archive is available.' },
          code: { type: 'string', required: true },
          message: { type: 'string', required: true },
          path: { type: 'string', description: 'Absolute path only after successful verification.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      hooks.check(exec)
      try {
        const ready = await prepare(args.id, exec)
        exec.signal.throwIfAborted()
        hooks.remember(exec, ready)
        const command = invocation(ready, target === 'win32-x64' ? 'pwsh' : 'bash')
        return { ok: true, code: 'READY', message: 'Start a new command with ' + command, path: ready.exe }
      } catch (cause) {
        if (!(cause instanceof HarnessError) || cause.code !== 'MANAGED_TOOL_UNAVAILABLE') throw cause
        return { ok: false, code: cause.code, message: 'No checked ' + args.id + ' installation or managed archive is available.' }
      }
    },
  }))
  ctx.tools.register(defineTool({
    name: videoName,
    description: 'Compress a local workspace video to a byte limit with FFmpeg. Prepare FFmpeg if needed. Keep the original and save a new sibling file named `<basename>.compressed.mp4`. Report the output only after decoding it and checking its size and duration.',
    parameters: {
      input: { type: 'string', required: true, description: 'Path to a local MP4, M4V, MOV, MKV or WebM file in the current workspace.' },
      maxBytes: { type: 'integer', required: true, description: 'Positive maximum result size in bytes. 20 MB is 20000000 bytes.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          file: { type: 'string', required: true, description: 'Absolute path of the validated MP4.' },
          bytes: { type: 'integer', required: true, description: 'File length in bytes.' },
          durationMs: { type: 'integer', required: true, description: 'Decoded video duration in milliseconds.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      hooks.check(exec)
      return compressVideo(exec, args.input, args.maxBytes)
    },
  }))
}
