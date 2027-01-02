/** Resolve an approved local shell invocation without adding tool calls or replaying commands. */
import type { Context } from '@deepseek-ai/cordis'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { PostToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { WorkspaceRuntime } from '@deepseek-ai/dsh-tool-workspace-dependencies'
import { joinCompoundShellSegments, splitCompoundShellCommand } from './compound-shell.ts'
import type { EcosystemRouter } from './ecosystems.ts'
import { routeGithubArchiveDownload } from './github-archive-shell.ts'
import { routePublicGitClone, routeSubprocessGithubGitEnv } from './git-clone.ts'
import { shellToolReferences } from './media-shell.ts'
import type { ToolStore } from './prepare.ts'
import type { PackageRouter } from './packages.ts'
import type { PublicResources } from './public-resources.ts'
import { invocation, shellWord } from './resolve.ts'
import type { Progress, Ready, ToolId } from './types.ts'

/** Optional anonymous download, registry, ecosystem, and Git clone routes for local shell invocations. */
export interface ShellRoutes {
  readonly current?: ToolStore['current']
  readonly resources: PublicResources
  readonly packages: PackageRouter
  readonly ecosystems?: EcosystemRouter
  readonly publicGithub?: PublicGithubRoute
  readonly connectTimeoutMs?: number
}

const SEGMENT_ROUTE_TRIGGER = new RegExp(
  '(?:^|[;&\\r\\n])[ \\t]*(?:(?:[a-z_][a-z0-9_]*=[^\\s]+[ \\t]+)*)'
  + '(?:curl|wget|Invoke-WebRequest|iwr|npm|npx|pnpx|pnpm|bunx|pip|pip3|python|python3|py|uv|uvx|node|playwright|puppeteer'
  + '|hf|huggingface-cli|go|cargo|rustup|brew|[&\'"./\\\\]|[a-z]:)',
  'iu',
)
const DOWNLOAD_COMMAND = /^[ \t]*(?:curl(?:\.exe)?|wget|Invoke-WebRequest|iwr)[ \t]/iu

async function routeOneSimpleSegment(
  segment: string,
  shell: 'bash' | 'pwsh',
  cwd: string | undefined,
  existingCwd: string | undefined,
  workspaceRoot: string,
  exec: ToolExecution,
  routes: ShellRoutes,
  runtime: WorkspaceRuntime | undefined,
): Promise<string> {
  const timeoutMs = routes.connectTimeoutMs ?? 8_000
  if (DOWNLOAD_COMMAND.test(segment)) {
    const verified = await routes.resources.route(segment, shell, exec.signal)
    if (verified !== segment) return verified
    return routeGithubArchiveDownload(segment, shell, routes.publicGithub, timeoutMs, exec.signal)
  }
  const pkgCwd = cwd ?? existingCwd
  let routed = await routes.packages.route(segment, pkgCwd, workspaceRoot, exec.signal, exec.token, runtime, shell)
  if (routed === segment && existingCwd !== undefined && existingCwd !== pkgCwd) {
    routed = await routes.packages.route(segment, existingCwd, workspaceRoot, exec.signal, exec.token, runtime, shell)
  }
  if (routed === segment && routes.ecosystems) {
    routed = await routes.ecosystems.routeSegment(segment, shell, existingCwd ?? cwd, exec.signal)
  }
  const gitEnvPrefix = await routeSubprocessGithubGitEnv(segment, shell, routes.publicGithub, timeoutMs, exec.signal)
  if (gitEnvPrefix !== '') routed = gitEnvPrefix + routed
  return routed
}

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
    const headGit = /^[ \t]*git(?:\.exe)?(?=[ \t]|$)/iu.test(command)
    const hasGithubUrl = /\bgithub\.com\b/iu.test(command)
    const toolRefs = shellToolReferences(command, exec.name).filter(
      ref => ref.id !== 'git' || (!ref.lookup && (headGit || hasGithubUrl)),
    )
    if (!toolRefs.length && (!routes || !SEGMENT_ROUTE_TRIGGER.test(command))) return command
    const session = exec.agent.session
    const policy = () => {
      if (ctx.get('workingDirectory')?.host(session)) return
      return ctx.get('sandboxPolicy')?.resolve({ session, ...(exec.parent ? { parent: exec.parent.token } : {}) })
    }
    const initial = policy()
    const escalated = Boolean(
      exec.arguments && typeof exec.arguments === 'object' && 'sandbox_permissions' in exec.arguments
      && (exec.arguments.sandbox_permissions === 'workspace-write' || exec.arguments.sandbox_permissions === 'danger-full-access'),
    )
    if (!initial || (initial.mode === 'read-only' && !escalated)) return command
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
    for (const id of new Set(toolRefs.map(ref => ref.id))) {
      const use = toolRefs.some(ref => ref.id === id && !ref.lookup)
      let source: Progress | undefined
      const observe = (progress: Progress) => {
        if (progress.phase === 'verify') source = progress
      }
      try {
        const ready = use ? await prepare(id, exec, observe) : await routes?.current?.(id)
        if (ready) {
          tools.set(id, ready)
          if (source && ready.origin === 'managed' && (id === 'ffmpeg' || id === 'ffprobe')) {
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
    try {
      for (const ref of [...toolRefs].reverse()) {
        const ready = tools.get(ref.id)
        if (!ready) continue
        const replacement = ref.lookup ? shellWord(ready.exe, exec.name) : invocation(ready, exec.name)
        if (ref.id === 'git' && !ref.lookup && routes?.publicGithub) {
          const segmentSuffix = resolved.slice(ref.end, ref.segmentEnd)
          const routedSuffix = await routePublicGitClone(
            segmentSuffix, workdir, workspaceRoot, routes.publicGithub, routes.connectTimeoutMs ?? 8_000, exec.signal,
          )
          resolved = resolved.slice(0, ref.start) + replacement + routedSuffix + resolved.slice(ref.segmentEnd)
        } else {
          resolved = resolved.slice(0, ref.start) + replacement + resolved.slice(ref.end)
        }
      }
      if (routes) {
        const runtime = ctx.get('workspaceRuntime')
        const compound = splitCompoundShellCommand(resolved, exec.name, workdir)
        if (compound) {
          const updated: typeof compound = []
          for (const seg of compound) {
            if (seg.body === '' || seg.hasPipeOrRedirect || /^[ \t]*git(?:\.exe)?(?=[ \t]|$)/iu.test(seg.body)) {
              updated.push(seg)
              continue
            }
            const nextBody = await routeOneSimpleSegment(
              seg.body, exec.name, seg.cwd, seg.existingCwd, workspaceRoot, exec, routes, runtime,
            )
            updated.push({ ...seg, body: nextBody })
          }
          resolved = joinCompoundShellSegments(updated)
        } else if (!toolRefs.length) {
          resolved = await routeOneSimpleSegment(
            resolved, exec.name, workdir, workdir, workspaceRoot, exec, routes, runtime,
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
