/** Resolve an approved local shell invocation without adding tool calls or replaying commands. */
import type { Context } from '@deepseek-ai/cordis'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { PostToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { routePublicGitClone } from './git-clone.ts'
import { mediaReferences } from './media-shell.ts'
import type { ToolStore } from './prepare.ts'
import type { PackageRouter } from './packages.ts'
import type { PublicResources } from './public-resources.ts'
import { invocation, shellWord } from './resolve.ts'
import type { Progress, Ready, ToolId } from './types.ts'

/** Optional anonymous download, registry, and Git clone routes for local shell invocations. */
export interface ShellRoutes {
  readonly current?: ToolStore['current']
  readonly resources: PublicResources
  readonly packages: PackageRouter
  readonly publicGithub?: PublicGithubRoute
  readonly connectTimeoutMs?: number
}

const SHELL_ROUTE_TRIGGER = /^[ \t]*(?:curl|wget|Invoke-WebRequest|iwr|npm|npx|pnpm|pip|py|uv|uvx|playwright|puppeteer|[&'"\/]|[a-z]:)/iu
const DOWNLOAD_COMMAND = /^[ \t]*(?:curl(?:\.exe)?|wget|Invoke-WebRequest|iwr)[ \t]/iu

function unavailable(cause: unknown): boolean {
  return cause instanceof HarnessError && ['MANAGED_DOWNLOAD_UNAVAILABLE', 'MANAGED_DOWNLOAD_TIMEOUT', 'MANAGED_TOOL_UNAVAILABLE'].includes(cause.code)
}

/**
 * Bind the Desktop mirror store to the regular Bash and PowerShell execution paths.
 * @param ctx - Overlay lifetime and current session services.
 * @param prepare - Resolve or install one pinned tool under the calling Session's policy.
 * @param routes - Anonymous download and registry selection for the native Desktop profile.
 */
export function installShellResolver(
  ctx: Context, prepare: (id: ToolId, exec: ToolExecution, notify: (progress: Progress) => void) => Promise<Ready>,
  routes?: ShellRoutes,
): void {
  const notes = new WeakMap<ToolExecution, string[]>()
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    const messages = notes.get(exec)
    if (!messages || result.isError || exec.signal.aborted || decision.kind !== 'accept' || 'content' in decision || 'value' in decision) return decision
    return { ...decision, content: [...result.content, ...messages.map(text => ({ type: 'text' as const, text }))] }
  })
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
    const media = mediaReferences(command, exec.name)
    const git = /^([ \t]*)git(?:\.exe)?(?=[ \t]|$)/iu.exec(command)
    if (!media.length && !git && (!routes || !SHELL_ROUTE_TRIGGER.test(command))) return command
    const session = exec.agent.session
    const policy = () => {
      if (ctx.get('workingDirectory')?.host(session)) return
      return ctx.get('sandboxPolicy')?.resolve({ session, ...(exec.parent ? { parent: exec.parent.token } : {}) })
    }
    const initial = policy()
    if (!initial || initial.mode === 'read-only') return command
    const { mode, workspaceRoot } = initial
    function checkAccess(): void {
      exec.signal.throwIfAborted()
      const current = policy()
      if (!current || mode !== current.mode || workspaceRoot !== current.workspaceRoot) {
        throw new HarnessError('The invoking workspace changed before execution.', 'MANAGED_TOOL_NOT_APPROVED')
      }
    }
    exec.signal.throwIfAborted()
    let resolved = command
    const tools = new Map<ToolId, Ready>()
    const messages: string[] = []
    const queries: ToolId[] = []
    for (const id of new Set(media.map(ref => ref.id))) {
      const use = media.some(ref => ref.id === id && !ref.lookup)
      let source: Progress | undefined
      const observe = (progress: Progress) => {
        if (progress.phase === 'verify') source = progress
      }
      try {
        const ready = use ? await prepare(id, exec, observe) : await routes?.current?.(id)
        if (ready) {
          tools.set(id, ready)
          if (source && ready.origin === 'managed') {
            messages.push(`Desktop downloaded and verified ${id} ${ready.version} from ${source.host} (${source.bytes} bytes) for this command. The system PATH is unchanged.`)
          }
        } else queries.push(id)
      } catch (cause) {
        if (!unavailable(cause)) throw cause
      }
      checkAccess()
    }
    if (queries.length) {
      messages.push(`If needed, run ${queries.join(' or ')} directly by name in a new shell call even if absent from PATH. Desktop automatically downloads and verifies missing tools from mirrors. No manual installation is needed.`)
    }
    if (messages.length) notes.set(exec, messages)
    for (const ref of media.reverse()) {
      const ready = tools.get(ref.id)
      if (!ready) continue
      const replacement = ref.lookup ? shellWord(ready.exe, exec.name) : invocation(ready, exec.name)
      resolved = resolved.slice(0, ref.start) + replacement + resolved.slice(ref.end)
    }
    try {
      if (git) {
        const ready = await prepare('git', exec, () => undefined)
        let suffix = resolved.slice(git[0].length)
        if (routes?.publicGithub) {
          suffix = await routePublicGitClone(
            suffix, workdir, workspaceRoot, routes.publicGithub, routes.connectTimeoutMs ?? 8_000, exec.signal,
          )
        }
        resolved = (git[1] ?? '') + invocation(ready, exec.name) + suffix
      } else if (!media.length && routes) {
        if (DOWNLOAD_COMMAND.test(command)) resolved = await routes.resources.route(command, exec.name, exec.signal)
        else if (workdir) {
          resolved = await routes.packages.route(
            command, workdir, workspaceRoot, exec.signal, exec.token, ctx.get('workspaceRuntime'), exec.name,
          )
        }
      }
    } catch (cause) {
      exec.signal.throwIfAborted()
      // If the network is offline, leave the original shell's normal resolution and errors intact.
      if (!unavailable(cause)) throw cause
    }
    checkAccess()
    return resolved
  })
}
