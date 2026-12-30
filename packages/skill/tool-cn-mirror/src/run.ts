/** Run Host-approved executables under the invoking tool's Session policy. */

import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { classifyRunnerFailure, matchesSignature } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyRequest } from '@deepseek-ai/dsh-sandbox-policy'
import { subprocessSpawnFailure } from '@deepseek-ai/dsh-subprocess'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { toolEnv } from './resolve.ts'

/** Cancellable argv-only process capability, issued by the Host for approved absolute executables. */
export type Run = (exe: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<{
  code: number
  out: string
  err: string
  /** Provider-owned scratch root for processes sharing one Session grant, absent for other runners. */
  sessionTempDir?: string
}>

/** Validated time and output limits for a managed subprocess. */
export interface RunConfig {
  /** Wall-clock budget in milliseconds for one subprocess. */
  readonly timeoutMs: number
  /** Time in milliseconds between cancellation and forced termination. */
  readonly graceMs: number
  /** Maximum bytes kept per output stream. */
  readonly outputMaxBytes: number
}

const milliseconds = Schema.number().step(1).min(1).max(2_147_483_647)

/** Loader settings for managed process lifetime and captured output. */
export const runConfig: Schema<Partial<RunConfig>, RunConfig> = Schema.object({
  timeoutMs: milliseconds.default(120_000),
  graceMs: milliseconds.default(2_000),
  outputMaxBytes: Schema.number().step(1).min(1).max(1024 ** 2).default(64 * 1024),
})

/**
 * Bind a Session runner factory to local Host providers and a Host-owned executable allowance.
 * @param ctx - Host context containing sandbox policy, confinement, and subprocess providers.
 * @param config - Validated process limits.
 * @param isApprovedExecutable - Host predicate for absolute executable paths approved by the local tool store.
 * @param launchEnvironment - Recheck dependencies and resolve tool-specific variables just before launch.
 * @returns Session runner factory. Set isolated to use only explicit environment entries and trusted executable paths.
 */
export function bindSessionRun(
  ctx: Context, config: RunConfig, isApprovedExecutable: (exe: string) => boolean,
  launchEnvironment?: (exe: string, signal: AbortSignal) => Promise<NodeJS.ProcessEnv>,
): (exec: Pick<ToolRunContext, 'signal' | 'agent' | 'host' | 'parent'>, isolated?: boolean) => Run {
  return function sessionRun(exec, isolated = false) {
    return async (exe, args, cwd, env, signal) => {
      const callerSignal = AbortSignal.any([exec.signal, signal])
      callerSignal.throwIfAborted()
      if (exec.host !== undefined || exec.parent?.host !== undefined
        || !isAbsolute(exe) || !isAbsolute(cwd) || !isApprovedExecutable(exe)) {
        throw new HarnessError('This executable is outside the local managed tool allowance.', 'MANAGED_TOOL_RUN_UNAPPROVED')
      }
      const sandboxPolicy = ctx.get('sandboxPolicy')
      const subprocess = ctx.get('subprocess')
      if (!sandboxPolicy || !subprocess) {
        throw new HarnessError('Managed tools require Session policy and subprocess providers.', 'MANAGED_TOOL_RUN_UNAVAILABLE')
      }
      const request: SandboxPolicyRequest = {}
      if (exec.agent !== undefined) request.session = exec.agent.session
      if (exec.parent !== undefined) request.parent = exec.parent.token
      const policy = sandboxPolicy.resolve(request)
      const hasPath = Object.keys(env).some(key => (process.platform === 'win32' ? key.toUpperCase() : key) === 'PATH')
      const path = toolEnv({ exe }, hasPath || isolated ? env : process.env, policy.workspaceRoot)
      const childEnv = isolated
        ? { ...Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])), ...env, ...path }
        : path
      const argv: readonly string[] = [exe, ...args]
      let confined: ConfinedArgv | undefined
      const timeout = new AbortController()
      const processSignal = AbortSignal.any([callerSignal, timeout.signal])
      const timer = setTimeout(() => {
        timeout.abort(new HarnessError('The managed tool exceeded its time limit.', 'MANAGED_TOOL_RUN_TIMEOUT'))
      }, config.timeoutMs)
      timer.unref()
      try {
        if (policy.mode !== 'danger-full-access') {
          const sandbox = ctx.get('sandbox')
          if (!sandbox) throw new HarnessError('Managed tools require a sandbox for this Session mode.', 'MANAGED_TOOL_RUN_UNAVAILABLE')
          confined = await sandbox.confine(argv, { ...policy, mode: policy.mode }, processSignal)
        }
        if (launchEnvironment) {
          Object.assign(childEnv, await launchEnvironment(exe, processSignal))
          if (!isApprovedExecutable(exe)) throw new HarnessError('The approved tool changed before launch.', 'MANAGED_TOOL_RUN_UNAPPROVED')
        }
        processSignal.throwIfAborted()
        const process = subprocess.spawn({
          argv: confined?.argv ?? argv, cwd, env: childEnv, signal: processSignal, graceMs: config.graceMs,
          stdio: { stdin: 'ignore', stdout: { maxBytes: config.outputMaxBytes }, stderr: { maxBytes: config.outputMaxBytes } },
        })
        const { exitCode } = await process.done
        processSignal.throwIfAborted()
        const out = process.collected.stdout?.readFrom(0).text ?? ''
        const err = process.collected.stderr?.readFrom(0).text ?? ''
        if (confined) {
          if (classifyRunnerFailure(exitCode, err, confined.runnerFailureRules)) {
            throw new HarnessError('The Session sandbox could not start the managed tool.', 'MANAGED_TOOL_RUN_UNAVAILABLE')
          }
          if (matchesSignature(exitCode, err, confined.denialSignatures)) {
            throw new HarnessError('The Session sandbox denied a managed tool operation.', 'MANAGED_TOOL_RUN_DENIED')
          }
        }
        const sessionTempDir = confined?.sessionTempDir
        return { code: exitCode ?? -1, out, err, ...sessionTempDir === undefined ? {} : { sessionTempDir } }
      } catch (cause) {
        processSignal.throwIfAborted()
        throw subprocessSpawnFailure(cause, 'managed tool')
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
