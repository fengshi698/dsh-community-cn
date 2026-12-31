/** Optional Host preparation of bundled runtimes and public package mirrors for local stdio MCP servers. @module */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'

/**
 * Resolve optional Host runtime and mirror overrides for a stdio MCP configuration without altering persisted settings.
 * @param ctx - Host context that may provide `stdioMcpLaunch`.
 * @param config - Resolved MCP server configuration after template expansion.
 * @param signal - Startup or probe cancellation signal.
 * @returns Configuration passed to the MCP transport.
 */
export async function prepareStdioConfig(ctx: Context, config: Config, signal: AbortSignal): Promise<Config> {
  if (config.transport !== 'stdio') return config
  const resolver = ctx.get('stdioMcpLaunch')
  if (resolver === undefined) return config
  const prepared = await resolver({
    command: config.command,
    args: config.args,
    env: config.env,
    ...(config.cwd === '' ? {} : { cwd: config.cwd }),
  }, signal)
  return {
    ...config,
    command: prepared.command,
    args: [...prepared.args],
    env: { ...prepared.env },
  }
}
