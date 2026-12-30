/** Verify a workspace video with FFmpeg and publish one independently checked MP4. */

import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, mkdtemp, open, realpath, rm, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import type { Run } from './run.ts'
import { missing, sameFile } from './store.ts'
import type { Ready } from './types.ts'

/** The schema, admission hook and registration share this name. */
export const videoName = 'cn_video_compress'

/** Host limits on video targets and encoder bitrate. */
export interface VideoConfig {
  /** Largest encoded file size a caller can request, in bytes. */
  maxTargetBytes: number
  /** Minimum video bitrate, in bits per second, before a target is considered infeasible. */
  minVideoBitrate: number
  /** Maximum bitrate budget for the optional AAC track, in bits per second. */
  maxAudioBitrate: number
}

/** Validated Host-side bounds for the video compression tool. */
export const videoConfig: Schema<Partial<VideoConfig>, VideoConfig> = Schema.object({
  maxTargetBytes: Schema.natural().min(1).max(Number.MAX_SAFE_INTEGER).default(2_000_000_000),
  minVideoBitrate: Schema.natural().min(1000).max(1_000_000).default(32_000),
  maxAudioBitrate: Schema.natural().min(16_000).max(320_000).default(96_000),
})

const windows = process.platform === 'win32'
const readFlags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
const formats = new Map([
  ['.mp4', 'mov'], ['.m4v', 'mov'], ['.mov', 'mov'], ['.mkv', 'matroska'], ['.webm', 'matroska'],
])

interface FileLocation {
  root: string
  rootStat: BigIntStats
  parent: string
  parentStat: BigIntStats
  input: string
  file: string
  format: string
  original: BigIntStats
}

interface VideoResult {
  file: string
  bytes: number
  durationMs: number
}

function localPath(path: string): boolean {
  if (!path || /[\u0000-\u001f\u007f]/u.test(path) || /^[\\/]{2}/u.test(path)) return false
  if (!windows) return !path.includes(':')
  // Only ordinary drive paths are permitted. This excludes device namespaces and alternate streams.
  const rest = path.replace(/^[a-z]:[\\/]/iu, '')
  return !/[:"<>|?*]/u.test(rest)
    && !/(?:^|[\\/])(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[. ]|[\\/]|$)/iu.test(rest)
}

function contains(root: string, path: string): boolean {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

function inputError() {
  return new HarnessError('Choose a regular MP4, M4V, MOV, MKV or WebM video in this local Session workspace.', 'CN_VIDEO_INPUT_INVALID')
}

function outputExists() {
  return new HarnessError('The compressed sibling file already exists. Move it before starting again.', 'CN_VIDEO_OUTPUT_EXISTS')
}

function targetTooSmall() {
  return new HarnessError('Could not fit the full video within the requested byte limit. Try a larger limit.', 'CN_VIDEO_LIMIT_UNREACHABLE')
}

function invalidVideo(output: boolean) {
  const message = output
    ? 'The compressed file could not be decoded in full or its duration did not match the input.'
    : 'FFmpeg could not decode a complete video from the input file.'
  const code = output ? 'CN_VIDEO_VALIDATION_FAILED' : 'CN_VIDEO_INPUT_UNREADABLE'
  return new HarnessError(message, code)
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (cause) {
    if (missing(cause)) return undefined
    throw cause
  }
}

async function findInput(workspace: string, requested: string): Promise<FileLocation> {
  if (!isAbsolute(workspace) || !localPath(workspace) || !localPath(requested)) throw inputError()
  const path = resolve(workspace, requested)
  const ext = extname(path)
  const format = formats.get(ext.toLowerCase())
  if (!format) throw inputError()
  const root = await realpath(workspace)
  if (!contains(workspace, path) && !contains(root, path)) throw inputError()
  const parent = await realpath(dirname(path)).catch((cause: unknown) => {
    if (missing(cause)) throw inputError()
    throw cause
  })
  if (!localPath(root) || !localPath(parent) || !contains(root, parent)) throw inputError()
  const rootStat = await lstat(root, { bigint: true })
  const parentStat = await lstat(parent, { bigint: true })
  const input = join(parent, basename(path))
  const original = await statIfPresent(input)
  if (!parentStat.isDirectory() || !original?.isFile() || original.size === 0n) throw inputError()
  const file = join(parent, basename(path, ext) + '.compressed.mp4')
  if (await statIfPresent(file)) throw outputExists()
  return { root, rootStat, parent, parentStat, input, file, format, original }
}

function sameDirectory(saved: BigIntStats, current: BigIntStats | undefined): boolean {
  return current?.isDirectory() === true && saved.dev === current.dev && saved.ino === current.ino
}

function samePublishedFile(saved: BigIntStats, current: BigIntStats | undefined): boolean {
  // Linking and removing the staging entry can both change ctime.
  return current?.isFile() === true && saved.dev === current.dev && saved.ino === current.ino
    && saved.size === current.size && saved.mode === current.mode && saved.mtimeNs === current.mtimeNs
}

function workspaceChanged() {
  return new HarnessError('The Session workspace changed during compression. Start a new call.', 'CN_VIDEO_WORKSPACE_CHANGED')
}

async function checkedDirectory(path: string, saved: BigIntStats): Promise<boolean> {
  const current = await statIfPresent(path)
  return sameDirectory(saved, current) && await realpath(path) === path
}

async function snapshotInput(location: FileLocation, destination: FileHandle, signal: AbortSignal) {
  const { input, original } = location
  signal.throwIfAborted()
  await using source = await open(input, readFlags)
  if (!sameFile(original, await source.stat({ bigint: true }))) throw inputError()
  for await (const chunk of source.createReadStream({ autoClose: false, signal }) as AsyncIterable<Buffer>) {
    signal.throwIfAborted()
    await destination.writeFile(chunk)
  }
  signal.throwIfAborted()
  const saved = await destination.stat({ bigint: true })
  if (saved.size !== original.size || !sameFile(original, await source.stat({ bigint: true }))) throw inputError()
  return saved
}

function inputArguments(path: string, format: string): string[] {
  const container = format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []
  return [
    '-xerror', '-err_detect', 'explode', '-protocol_whitelist', 'file', '-f', format, ...container,
    '-i', 'file:' + path,
  ]
}

function decodedTime(out: string): number | undefined {
  const final = out.trimEnd().split(/\r?\n/u)
  if (final.pop() !== 'progress=end') return undefined
  let micros: number | undefined
  let frame = 0
  for (const line of final.reverse()) {
    if (line.startsWith('progress=')) break
    if (line.startsWith('out_time_us=')) micros = Number(line.slice('out_time_us='.length))
    if (line.startsWith('frame=')) frame = Number(line.slice('frame='.length))
  }
  if (!Number.isSafeInteger(frame) || frame <= 0 || micros === undefined || !Number.isSafeInteger(micros) || micros <= 0) return undefined
  return micros / 1000
}

type Process = (args: readonly string[]) => ReturnType<Run>

const picture = ['-map', '0:V:0']
const pictureAndSound = [...picture, '-map', '0:a:0?', '-sn', '-dn']

async function decodeVideo(run: Process, path: string, format: string, output: boolean): Promise<number> {
  // A video-only output gives progress the picture's timeline without an audio clock.
  const result = await run([...inputArguments(path, format), ...picture, '-an', '-progress', 'pipe:1', '-f', 'null', '-'])
  const durationMs = decodedTime(result.out)
  if (result.code !== 0 || durationMs === undefined) throw invalidVideo(output)
  return durationMs
}

async function verifyOutputAudio(run: Process, path: string): Promise<void> {
  // The video stream keeps the null output valid when the source has no audio.
  const result = await run([...inputArguments(path, 'mov'), ...pictureAndSound, '-c:v', 'copy', '-f', 'null', '-'])
  if (result.code !== 0) throw invalidVideo(true)
}

function rateBudget(config: VideoConfig, bytes: number, durationMs: number) {
  // Keep space for MP4 overhead and encoder bitrate variation.
  const bitrate = Math.floor(0.92 * bytes * 8000 / durationMs)
  const audio = Math.max(16_000, Math.min(config.maxAudioBitrate, Math.floor(bitrate / 5)))
  const video = Math.min(100_000_000, bitrate - audio)
  if (video < config.minVideoBitrate) throw targetTooSmall()
  return { video, audio }
}

async function transcode(
  run: Process, config: VideoConfig, input: string, format: string, output: string, maxBytes: number,
): Promise<{ bytes: number; durationMs: number; stat: BigIntStats }> {
  const encoders = await run(['-encoders'])
  if (encoders.code !== 0 || !/^\s*V\S{5}\s+libx264\s/mu.test(encoders.out) || !/^\s*A\S{5}\s+aac\s/mu.test(encoders.out)) {
    throw new HarnessError('FFmpeg needs the libx264 and AAC encoders for MP4 compression.', 'CN_VIDEO_ENCODERS_UNAVAILABLE')
  }
  const sourceMs = await decodeVideo(run, input, format, false)
  const { audio, video } = rateBudget(config, maxBytes, sourceMs)
  let rate = video
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run([
      ...inputArguments(input, format), ...pictureAndSound,
      '-map_metadata', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-preset', 'fast', '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-b:v', String(rate), '-maxrate', String(rate), '-bufsize', String(rate * 2),
      '-c:a', 'aac', '-b:a', String(audio), '-ac', '2', '-movflags', '+faststart',
      '-f', 'mp4', '-n', 'file:' + output,
    ])
    const stat = await statIfPresent(output)
    if (result.code !== 0 || !stat?.isFile() || stat.size <= 0n) throw invalidVideo(true)
    const bytes = Number(stat.size)
    if (bytes <= maxBytes) {
      const durationMs = await decodeVideo(run, output, 'mov', true)
      if (Math.abs(durationMs - sourceMs) > Math.min(1_000, sourceMs * 0.05)) throw invalidVideo(true)
      await verifyOutputAudio(run, output)
      if (!sameFile(stat, await lstat(output, { bigint: true }))) throw invalidVideo(true)
      return { bytes, durationMs: Math.round(durationMs), stat }
    }
    await unlink(output)
    rate = Math.floor(rate * 0.9 * maxBytes / bytes)
    if (rate < config.minVideoBitrate) break
  }
  throw targetTooSmall()
}

/**
 * Bind video compression to one Host's checked Session capabilities.
 * @param config - Validated video target and bitrate limits.
 * @param workspace - Resolve the current writable, local workspace of this call.
 * @param prepare - Prepare the approved FFmpeg binary with preparation progress.
 * @param sessionRun - Parent-policy-bound process capability for the approved call.
 * @returns Compressor accepting only its call context, source path, and target size.
 */
export function createVideoCompressor(
  config: VideoConfig, workspace: (exec: ToolRunContext) => string,
  prepare: (exec: ToolRunContext) => Promise<Ready>, sessionRun: (exec: ToolRunContext) => Run,
) {
  return async function compressVideo(exec: ToolRunContext, input: string, maxBytes: number): Promise<VideoResult> {
    const { signal } = exec
    signal.throwIfAborted()
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > config.maxTargetBytes) {
      throw new HarnessError(`The byte limit must be an integer between 1 and ${config.maxTargetBytes}.`, 'INVALID_ARGS')
    }
    const workspacePath = workspace(exec)
    let published: BigIntStats | undefined
    try {
      const location = await findInput(workspacePath, input)
      const { root, rootStat, parent, parentStat, file, format } = location
      function checkPermission() {
        signal.throwIfAborted()
        if (workspace(exec) !== workspacePath) throw workspaceChanged()
      }
      async function checkWorkspace() {
        checkPermission()
        if (await realpath(workspacePath) !== root || !await checkedDirectory(root, rootStat)
          || !await checkedDirectory(parent, parentStat)) throw workspaceChanged()
        checkPermission()
      }
      await checkWorkspace()
      const directory = await mkdtemp(join(parent, '.dsh-video-'))
      const directoryStat = await lstat(directory, { bigint: true })
      const snapshot = join(directory, 'input')
      const output = join(directory, 'output.mp4')
      let outcome: Pick<VideoResult, 'bytes' | 'durationMs'>
      try {
        await using snapshotHandle = await open(snapshot, 'wx', 0o600)
        const snapshotStat = await snapshotInput(location, snapshotHandle, signal)
        async function checkSnapshot() {
          if (!await checkedDirectory(directory, directoryStat)) throw invalidVideo(true)
          const current = await statIfPresent(snapshot)
          if (!current || !sameFile(snapshotStat, current)) {
            throw new HarnessError('The staged video input changed during compression. Start a new call.', 'CN_VIDEO_INPUT_CHANGED')
          }
        }
        await checkWorkspace()
        await checkSnapshot()
        const ready = await prepare(exec)
        const run = sessionRun(exec)
        const checkedRun: Process = async (args) => {
          await checkWorkspace()
          await checkSnapshot()
          const result = await run(ready.exe, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats', ...args], directory, {}, signal)
          await checkSnapshot()
          return result
        }
        const { bytes, durationMs, stat } = await transcode(checkedRun, config, snapshot, format, output, maxBytes)
        await checkWorkspace()
        await checkSnapshot()
        if (!sameFile(stat, await lstat(output, { bigint: true }))) throw invalidVideo(true)
        if (!sameFile(location.original, await lstat(location.input, { bigint: true }))) throw inputError()
        checkPermission()
        try {
          await link(output, file)
        } catch (cause) {
          if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') throw outputExists()
          throw cause
        }
        published = stat
        outcome = { bytes, durationMs }
      } finally {
        if (sameDirectory(directoryStat, await statIfPresent(directory))) await rm(directory, { recursive: true, force: true })
      }
      await checkWorkspace()
      if (!samePublishedFile(published, await statIfPresent(file))) throw invalidVideo(true)
      checkPermission()
      return { file, ...outcome }
    } catch (cause) {
      // Once linked, a concurrent save can replace the destination between lstat and unlink.
      if (published) {
        throw new HarnessError(
          'Could not confirm video delivery. A file may remain at the destination. Check the previous workspace before retrying.',
          'CN_VIDEO_DELIVERY_UNCERTAIN', { cause },
        )
      }
      signal.throwIfAborted()
      if (cause instanceof HarnessError) throw cause
      throw new HarnessError('Could not access the video or save a new file in this workspace. Check write access and free space.', 'CN_VIDEO_FILE_ACCESS', { cause })
    }
  }
}
