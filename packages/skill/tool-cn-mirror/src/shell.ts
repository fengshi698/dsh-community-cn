/** Resolve an approved local shell invocation without adding tool calls or replaying commands. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { toolId } from './catalog.ts'
import { invocation } from './resolve.ts'
import type { Ready, ToolId } from './types.ts'

/**
 * Bind the Desktop mirror store to the regular Bash and PowerShell execution paths.
 * @param ctx - Overlay lifetime and current session services.
 * @param prepare - Resolve or install one pinned tool under the calling Session's policy.
 */
export function installShellResolver(ctx: Context, prepare: (id: ToolId, exec: ToolExecution) => Promise<Ready>): void {
  ctx.provide('localShellCommand', async (command, exec) => {
    if (!exec.agent || exec.host || exec.parent?.host || (exec.name !== 'bash' && exec.name !== 'pwsh')) return command
    // Never inspect arguments for tool names, parse scripts, or redirect explicit paths.
    const match = /^([ \t]*)(ffmpeg|ffprobe|git)(?:\.exe)?(?=[ \t]|$)/iu.exec(command)
    const id = toolId.safeParse(match?.[2]?.toLowerCase()).data
    if (!match || !id) return command
    const session = exec.agent.session
    const policy = () => {
      if (ctx.get('workingDirectory')?.host(session)) return
      return ctx.get('sandboxPolicy')?.resolve({ session, ...(exec.parent ? { parent: exec.parent.token } : {}) })
    }
    const initial = policy()
    if (!initial || initial.mode === 'read-only') return command
    exec.signal.throwIfAborted()
    let ready: Ready | undefined
    try {
      ready = await prepare(id, exec)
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
    if (!ready) return command
    return (match[1] ?? '') + invocation(ready, exec.name) + command.slice(match[0].length)
  })
}
