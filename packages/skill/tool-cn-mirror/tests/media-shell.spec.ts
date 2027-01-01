/** Desktop media discovery and invocation through the authorized shell resolver. */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { installShellResolver } from '../src/shell.ts'
import type { Ready, ToolId } from '../src/types.ts'

function shell(home = '/verified') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const policy = { mode: 'workspace-write', workspaceRoot: '/workspace' }
  ctx.provide('sandboxPolicy', { resolve: () => policy })
  const prepare = vi.fn(async (id: ToolId): Promise<Ready> => ({
    id, version: '9.0', origin: 'managed', exe: home + '/' + id,
  }))
  installShellResolver(ctx, prepare)
  const controller = new AbortController()
  const resolve = (command: string, name = 'bash') => ctx.localShellCommand!(command, {
    name, agent: { session: {} }, signal: controller.signal,
  } as ToolExecution)
  return { resolve, prepare, controller, policy }
}

it.skipIf(process.platform === 'win32')('discovers and runs the verified binary once in a list with pipes and redirection', async () => {
  const home = await mkdtemp(join(tmpdir(), "小王's clips "))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  for (const id of ['ffmpeg', 'ffprobe']) {
    await writeFile(join(home, id), '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o700 })
  }
  const path = join(home, 'bin')
  await mkdir(path)
  for (const cmd of ['which', 'curl', 'ls', 'head']) {
    const binary = cmd === 'ls' ? '/bin/ls' : '/usr/bin/' + cmd
    await symlink(binary, join(path, cmd))
  }
  const { resolve, prepare } = shell(home)
  const run = async (command: string) => (await promisify(execFile)('/bin/bash', ['-c', await resolve(command)], {
    cwd: home, env: { PATH: path },
  })).stdout
  const first = await run('which ffmpeg ffprobe curl; ffmpeg -version 2>&1 | head -2; echo once >> count')
  expect(first.split('\n')).toEqual([join(home, 'ffmpeg'), join(path, 'curl'), join(home, 'ffmpeg'), '-version', ''])
  expect(prepare.mock.calls.map(([id]) => id)).toEqual(['ffmpeg'])
  expect(await run('ls count; ffprobe -v error "片尾 ; ffmpeg.mp4"')).toBe('count\n' + join(home, 'ffprobe') + '\n-v\nerror\n片尾 ; ffmpeg.mp4\n')
  expect(await readFile(join(home, 'count'), 'utf8')).toBe('once\n')
  expect(await run('command -v ffmpeg && ffmpeg -version && ffmpeg -i "my clip"')).toContain(join(home, 'ffmpeg') + '\n-i\nmy clip\n')
  expect(prepare.mock.calls.map(([id]) => id)).toEqual(['ffmpeg', 'ffprobe', 'ffmpeg'])
  const frames = await run('true && for t in 0 0.6; do ffmpeg -ss "$t" -i "片尾.mp4"; done')
  expect(frames).toBe(['0', '0.6'].map(t => join(home, 'ffmpeg') + '\n-ss\n' + t + '\n-i\n片尾.mp4\n').join(''))
  expect(prepare).toHaveBeenCalledTimes(4)
  expect(await run('if command -v ffmpeg >/dev/null; then ffmpeg -version; else echo missing; fi')).toBe(join(home, 'ffmpeg') + '\n-version\n')
})

it('resolves both media commands without touching quoted filter syntax or text arguments', async () => {
  const { resolve } = shell()
  const args = ' -filter_complex "[1:v]scale=260:260[logo];[0:v][logo]overlay=830:174" out.mp4'
  expect(await resolve('ffmpeg' + args + ' && ffprobe out.mp4')).toBe("'/verified/ffmpeg'" + args + " && '/verified/ffprobe' out.mp4")
  expect(await resolve('echo ffmpeg\nffprobe -version | head -1')).toBe("echo ffmpeg\n'/verified/ffprobe' -version | head -1")
  expect(await resolve('Get-ChildItem; FFprobe.exe -version', 'pwsh')).toBe("Get-ChildItem; & '/verified/ffprobe' -version")
  expect(await resolve('if false; then echo ffmpeg; else ffprobe -version; fi')).toBe("if false; then echo ffmpeg; else '/verified/ffprobe' -version; fi")
  expect(await resolve('for f in *.mp4; do command ffmpeg -i "$f" out.mp4; done')).toBe('for f in *.mp4; do command \'/verified/ffmpeg\' -i "$f" out.mp4; done')
})

it('leaves pure discovery, arguments, explicit paths and embedded scripts alone', async () => {
  const { resolve, prepare } = shell()
  for (const command of [
    'command -v ffmpeg', 'which ffprobe ffmpeg', 'command -v ffmpeg || echo missing',
    'echo ffmpeg; printf "%s" "text; ffmpeg -version"', 'echo foo # ffmpeg; ffmpeg -version',
    "bash -c 'true; ffmpeg -version'", "cat <<'EOF'\nffmpeg -version\nEOF",
    'printf "%s" "$(echo foo; ffmpeg -version)"', 'echo ok; ./ffmpeg -h; /usr/bin/ffprobe -v',
    'ls; ffmpeg-wrapper -v', 'echo x\\; ffmpeg -v', 'echo x; git status',
    'for f in ffmpeg ffprobe; do echo "$f"; done', 'printf "do ffmpeg; then ffprobe"',
  ]) expect(await resolve(command)).toBe(command)
  for (const command of ['Get-Command ffmpeg', "Write-Host 'x; ffmpeg -v'", 'Write-Output @"\nffprobe -h\n"@']) {
    expect(await resolve(command, 'pwsh')).toBe(command)
  }
  expect(prepare).not.toHaveBeenCalled()
})

it('keeps offline fallback local to a tool, rejects corruption and rechecks workspace access', async () => {
  const { resolve, prepare, policy } = shell()
  prepare.mockRejectedValueOnce(new HarnessError('Offline', 'MANAGED_DOWNLOAD_UNAVAILABLE'))
  expect(await resolve('echo ok; ffprobe -version; ffmpeg -version')).toBe("echo ok; ffprobe -version; '/verified/ffmpeg' -version")
  prepare.mockRejectedValueOnce(new HarnessError('Corrupt', 'MANAGED_DOWNLOAD_CACHE_CHANGED'))
  await expect(resolve('ls; ffmpeg -version')).rejects.toMatchObject({ code: 'MANAGED_DOWNLOAD_CACHE_CHANGED' })
  prepare.mockImplementationOnce(async () => {
    policy.workspaceRoot = '/other'
    throw new HarnessError('Offline', 'MANAGED_DOWNLOAD_TIMEOUT')
  })
  await expect(resolve('ls; ffmpeg -version')).rejects.toMatchObject({ code: 'MANAGED_TOOL_NOT_APPROVED' })
})

it('retains an earlier media invocation when a later command contains a script', async () => {
  const { resolve } = shell()
  const script = "python3 - <<'PY'\nffprobe = 'unrelated text'\nPY"
  expect(await resolve('ls; ffmpeg -version | head -1; ' + script)).toBe("ls; '/verified/ffmpeg' -version | head -1; " + script)
})

it('does not prepare another binary after cancellation', async () => {
  const { resolve, prepare, controller } = shell()
  prepare.mockImplementationOnce(async () => {
    controller.abort()
    throw new HarnessError('Offline', 'MANAGED_DOWNLOAD_UNAVAILABLE')
  })
  await expect(resolve('ls; ffprobe -h; ffmpeg -h')).rejects.toMatchObject({ name: 'AbortError' })
  expect(prepare).toHaveBeenCalledOnce()
})
