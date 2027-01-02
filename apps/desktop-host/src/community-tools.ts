/** Desktop-only overlay for the private tool package staged beside this Host. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-deepseek-auth'
import type {} from '@deepseek-ai/dsh-tool-cn-mirror'
import { createRequire } from 'node:module'

/**
 * Resolve the overlay from the private Host before profile interception is installed.
 * @param community - Whether the native launcher selected its independent community profile.
 * @returns Required local patches, or no patches for the regular Desktop Host.
 */
export function communityToolPatches(community: boolean): string[] {
  if (!community) return []
  return [createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tool-cn-mirror/cordis.patch.yml')]
}

function chatFixture(argument: string) {
  const match = /^([1-9][0-9]{3,4})\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u.exec(argument)
  if (match === null || Number(match[1]) < 1024 || Number(match[1]) > 65535) {
    throw /* plain-error: The private smoke launcher supplies an ephemeral port and UUID. */ new Error('Invalid community chat fixture')
  }
  return { port: Number(match[1]), nonce: argument.slice(argument.indexOf('.') + 1) }
}

/**
 * Install the local mirror target without overriding the normal sign-in or provider selection.
 * @param smoke - Optional one-use loopback test fixture from the packaging harness.
 * @returns Profile setup for the native community build.
 */
export function communitySetup(smoke?: string): (ctx: Context) => void {
  const fixture = smoke === undefined ? undefined : chatFixture(smoke)
  if (fixture) process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:' + String(fixture.port)
  return (ctx) => {
    if (fixture) ctx.provide('deepseekAuthBilling', Object.assign(() => 'api-key' as const, { fixture }))
    ctx.provide('communityMirrorEnabled', true)
    const target = process.platform + '-' + process.arch
    if (target === 'darwin-arm64' || target === 'win32-x64') ctx.provide('communityToolTarget', target)
  }
}
