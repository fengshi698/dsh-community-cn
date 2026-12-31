/** Tests optional Host stdio runtime and mirror preparation during MCP probe and live connection startup. */

import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import Tools from '@deepseek-ai/dsh-tools'
import type { Transport } from '@modelcontextprotocol/client'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'

const { stdioSpawns, MockClient, MockTransport } = vi.hoisted(() => {
  const stdioSpawns: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }[] = []
  class MockTransport {
    onclose?: () => void
    start = async () => {}
    send = async () => {}
    close = async () => { this.onclose?.() }
  }
  class MockClient {
    transport: Transport | undefined
    async connect(transport: Transport): Promise<void> {
      this.transport = transport
      await transport.start()
    }
    getServerCapabilities = () => ({ tools: {} })
    getInstructions = () => ''
    getServerVersion = () => ({ name: 'fixture-mcp', version: '1.0.0' })
    listTools = async () => ({ tools: [] })
    close = async () => {}
    request = async (req: { method: string }) => {
      if (req.method === 'tools/list') return { tools: [] }
      throw new Error(`unexpected request: ${req.method}`)
    }
  }
  return { stdioSpawns, MockClient, MockTransport }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({
  ...await importOriginal<typeof import('@modelcontextprotocol/client')>(),
  Client: MockClient,
  StreamableHTTPClientTransport: vi.fn(function () { return new MockTransport() }),
}))
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(function (params: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }) {
    stdioSpawns.push(params)
    return new MockTransport()
  }),
}))

import { probeServer } from '@deepseek-ai/dsh-mcp-client/src/probe.ts'

describe('stdioMcpLaunch hook', () => {
  beforeEach(() => {
    stdioSpawns.length = 0
  })

  it('applies bundled runtime and mirror overrides to stdio probes and live connections', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(NativeToolRegistry)
    ctx.provide('stdioMcpLaunch', async launch => ({
      command: '/bundled/node',
      args: ['/bundled/pnpm.mjs', 'dlx', ...launch.args.filter(arg => arg !== '-y')],
      env: { ...launch.env, npm_config_registry: 'https://registry.npmmirror.com/' },
    }))

    const spec = McpClient.Config({
      transport: 'stdio',
      serverName: 'fs',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      env: { USER_FLAG: '1' },
      cwd: '/tmp',
      toolCallTimeoutMs: 10_000,
      startupTimeoutMs: 10_000,
      failOnStartupError: true,
      closeTimeoutMs: 2_000,
      expandTemplates: false,
      toolLoading: 'eager',
      catalogDescriptionMaxLength: 200,
    })

    const probed = await probeServer(ctx, spec, { timeoutMs: 5_000 })
    expect(probed.ok).toBe(true)
    expect(stdioSpawns[0]).toMatchObject({
      command: '/bundled/node',
      args: ['/bundled/pnpm.mjs', 'dlx', '@modelcontextprotocol/server-filesystem', '/tmp'],
    })
    expect(stdioSpawns[0]?.env).toMatchObject({
      USER_FLAG: '1',
      npm_config_registry: 'https://registry.npmmirror.com/',
    })

    await ctx.plugin(McpClient, spec)
    await vi.waitFor(() => { expect(stdioSpawns).toHaveLength(2) })
    expect(stdioSpawns[1]).toMatchObject({
      command: '/bundled/node',
      args: ['/bundled/pnpm.mjs', 'dlx', '@modelcontextprotocol/server-filesystem', '/tmp'],
    })
  })
})
