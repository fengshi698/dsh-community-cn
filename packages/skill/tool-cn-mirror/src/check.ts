/** Functional checks for the standalone probe and portable Git distributions. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { Run } from './run.ts'
import type { Asset } from './types.ts'

const probeSample = z.object({
  streams: z.array(z.object({ codec_type: z.literal('audio'), sample_rate: z.literal('8000') })).length(1),
  format: z.object({ duration: z.string().regex(/^1(?:\.0+)?$/u) }),
})

function probeFailure() {
  return new HarnessError('ffprobe failed the version or audio metadata check.', 'MANAGED_TOOL_CHECK_FAILED')
}

/**
 * Verify the reported version and read a synthetic audio sample without accessing user media.
 * @param exe - Absolute FFprobe path.
 * @param dir - Working directory for the check.
 * @param run - Approved Session runner.
 * @param signal - Cancellation of the check.
 * @param expected - Pinned version for a managed tool.
 * @returns Version reported by the working probe.
 */
export async function checkedProbeVersion(
  exe: string, dir: string, run: Run, signal: AbortSignal, expected?: string,
): Promise<string> {
  signal.throwIfAborted()
  const result = await run(exe, ['-version'], dir, {}, signal)
  signal.throwIfAborted()
  const version = /^ffprobe version n?([0-9]+(?:\.[0-9]+)+)(?=[\s-]|$)/u.exec(result.out)?.[1]
  if (result.code !== 0 || !version || (expected !== undefined && version !== expected)) throw probeFailure()

  const temp = await mkdtemp(join(tmpdir(), 'dsh-probe-'))
  try {
    const file = join(temp, 'silence.wav')
    // RIFF PCM, one second of 8-bit unsigned mono silence at 8000 Hz.
    const header = Buffer.from('52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000', 'hex')
    await writeFile(file, Buffer.concat([header, Buffer.alloc(8000, 128)]), { flag: 'wx', mode: 0o600, signal })
    signal.throwIfAborted()
    const parsed = await run(exe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,sample_rate:format=duration', '-of', 'json', file,
    ], dir, {}, signal)
    signal.throwIfAborted()
    let info: unknown
    try {
      info = JSON.parse(parsed.out)
    } catch {
      throw probeFailure()
    }
    if (parsed.code !== 0 || !probeSample.safeParse(info).success) throw probeFailure()
    return version
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

/**
 * Check a newly staged or reused standalone tool.
 * @param asset - Trusted archive selection.
 * @param exe - Absolute path within the verified installation.
 * @param run - Approved Session runner.
 * @param signal - Cancellation of the check.
 * @returns After the executable proves its expected version and capability.
 */
export async function checkOptional(asset: Asset, exe: string, run: Run, signal: AbortSignal): Promise<void> {
  if (asset.id === 'ffprobe') {
    await checkedProbeVersion(exe, dirname(exe), run, signal, asset.version)
    return
  }
  signal.throwIfAborted()
  const result = await run(exe, ['--version'], dirname(exe), {}, signal)
  signal.throwIfAborted()
  const version = asset.target === 'win32-x64' ? '2.56.1.windows.2' : asset.version
  if (result.code !== 0 || result.out.trim() !== 'git version ' + version) {
    throw new HarnessError('The private Git version check failed.', 'MANAGED_TOOL_CHECK_FAILED')
  }
}
