/** Resolve an approved local shell invocation without adding tool calls or replaying commands. */
import type { Context } from '@deepseek-ai/cordis'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { toolId } from './catalog.ts'
import { routePublicGitClone } from './git-clone.ts'
import type { PackageRouter } from './packages.ts'
import type { PublicResources } from './public-resources.ts'
import { invocation } from './resolve.ts'
import type { Ready, ToolId } from './types.ts'

/** Optional anonymous download, registry, and Git clone routes for local shell invocations. */
export interface ShellRoutes {
  readonly resources: PublicResources
  readonly packages: PackageRouter
  readonly publicGithub?: PublicGithubRoute
  readonly connectTimeoutMs?: number
}

const SHELL_ROUTE_TRIGGER = /^[ \t]*(?:curl|wget|Invoke-WebRequest|iwr|npm|npx|pnpm|pip|py|uv|uvx|playwright|puppeteer|[&'"\/]|[a-z]:)/iu
const DOWNLOAD_COMMAND = /^[ \t]*(?:curl(?:\.exe)?|wget|Invoke-WebRequest|iwr)[ \t]/iu

/**
 * Bind the Desktop mirror store to the regular Bash and PowerShell execution paths.
 * @param ctx - Overlay lifetime and current session services.
 * @param prepare - Resolve or install one pinned tool under the calling Session's policy.
 * @param routes - Anonymous download and registry selection for the native Desktop profile.
 */
export function installShellResolver(
  ctx: Context, prepare: (id: ToolId, exec: ToolExecution) => Promise<Ready>,
  routes?: ShellRoutes,
): void {
  if (routes) ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'bash' && exec.name !== 'pwsh') return next()
    let value: unknown
    try {
      const result = await next()
      if (!result.isError && !exec.signal.aborted) value = result.value
      return result
    } finally {
      routes.packages.finish(exec.token, value)
    }
  })
  ctx.provide('localShellCommand', async (command, exec, workdir) => {
    if (!exec.agent || exec.host || exec.parent?.host || (exec.name !== 'bash' && exec.name !== 'pwsh')) return command
    // Never inspect arguments for tool names, parse scripts, or redirect explicit paths.
    const match = /^([ \t]*)(ffmpeg|ffprobe|git)(?:\.exe)?(?=[ \t]|$)/iu.exec(command)
    const id = toolId.safeParse(match?.[2]?.toLowerCase()).data
    if (!id && (!routes || !SHELL_ROUTE_TRIGGER.test(command))) return command
    const session = exec.agent.session
    const policy = () => {
      if (ctx.get('workingDirectory')?.host(session)) return
      return ctx.get('sandboxPolicy')?.resolve({ session, ...(exec.parent ? { parent: exec.parent.token } : {}) })
    }
    const initial = policy()
    if (!initial || initial.mode === 'read-only') return command
    exec.signal.throwIfAborted()
    let resolved = command
    try {
      if (match && id) {
        const ready = await prepare(id, exec)
        let suffix = command.slice(match[0].length)
        if (id === 'git' && routes?.publicGithub) {
          suffix = await routePublicGitClone(
            suffix, workdir, initial.workspaceRoot, routes.publicGithub, routes.connectTimeoutMs ?? 8_000, exec.signal,
          )
        }
        resolved = (match[1] ?? '') + invocation(ready, exec.name) + suffix
      } else if (routes) {
        if (DOWNLOAD_COMMAND.test(command)) resolved = await routes.resources.route(command, exec.name, exec.signal)
        else if (workdir) {
          resolved = await routes.packages.route(
            command, workdir, initial.workspaceRoot, exec.signal, exec.token, ctx.get('workspaceRuntime'), exec.name,
          )
        }
      }
    } catch (cause) {
      exec.signal.throwIfAborted()
      // If the network is offline, leave the original shell's normal resolution and errors intact.
      if (!(cause instanceof HarnessError) || !['MANAGED_DOWNLOAD_UNAVAILABLE', 'MANAGED_DOWNLOAD_TIMEOUT', 'MANAGED_TOOL_UNAVAILABLE'].includes(cause.code)) throw cause
    }
    exec.signal.throwIfAborted()
    const current = policy()
    if (!current || initial.mode !== current.mode || initial.workspaceRoot !== current.workspaceRoot) {
      throw new HarnessError('The invoking workspace changed before execution.', 'MANAGED_TOOL_NOT_APPROVED')
    }
    return resolved
  })
}
