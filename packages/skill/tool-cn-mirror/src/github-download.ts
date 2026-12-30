/** Transfer or import a pinned public GitHub file into the approved local Session workspace. */

import type { BigIntStats } from 'node:fs'
import { link, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { PublicCatalog, PublicFileRecord, PublicMirrorTemplate } from './catalog.ts'
import { preserveSourceMark } from './source-mark.ts'
import { missing, readPinned, sameFile } from './store.ts'
import type { Download, Transport } from './transport.ts'
import type { Source } from './types.ts'

/** Model-facing name shared by the public file tool and Session approval. */
export const githubDownloadName = 'cn_github_download'

/** A trusted public file selection and its new workspace destination. */
export type PublicFile = Pick<PublicFileRecord, 'kind' | 'url' | 'bytes' | 'sha256'> & { output: string }

/**
 * Build the exact artifact URLs used by both HTTPS diagnostics and downloads.
 * @param file - Host-verified file lock.
 * @param templates - Release-signed route rules selected by the Host.
 * @returns Matching mirror routes followed by the distinct official route.
 */
export function publicSources(
  file: Pick<PublicFileRecord, 'url' | 'kind'>, templates: readonly PublicMirrorTemplate[] = [],
): Source[] {
  const redirects = file.kind === 'release' ? ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'] : []
  return [
    ...templates.filter(template => template.kind === file.kind)
      .map(template => ({ url: template.prefix + file.url, redirects: [...template.redirects] })),
    { url: file.url, redirects },
  ]
}

/**
 * Convert one public file record into a transport request shared by probes and delivery.
 * @param record - Host-owned public file pin.
 * @param templates - Release-signed matching rules selected by the Host.
 * @returns Transfer identity, verified media types and permitted routes.
 */
export function publicDownload(record: PublicFileRecord, templates: readonly PublicMirrorTemplate[]): Download {
  return {
    key: JSON.stringify([record.kind, record.url, record.sha256]), bytes: record.bytes,
    sha256: record.sha256, contentTypes: record.contentTypes, sources: publicSources(record, templates),
  }
}

/**
 * Look up the exact requested public URL without normalizing or querying the network.
 * @param catalog - Host-validated public file records.
 * @param url - Exact official URL supplied to a registered tool.
 * @returns The matching Host lock.
 * @throws {HarnessError} If the URL is unknown to the Host.
 */
export function pinnedPublicFile(catalog: PublicCatalog, url: string): PublicFileRecord {
  const record = catalog.files.get(url)
  if (!record) throw new HarnessError('No trusted file pin matches that URL. Choose a file from the Host public catalog.', 'CN_GITHUB_FILE_UNPINNED')
  return record
}

function pathError() {
  return new HarnessError('Use a relative path inside the current workspace with an existing regular parent directory.', 'CN_GITHUB_PATH_INVALID')
}

function invalidBytes() {
  return new HarnessError('The file does not match the trusted length, digest or archive format. Select the exact pinned file.', 'CN_GITHUB_FILE_MISMATCH')
}

function outputExists() {
  return new HarnessError('The destination already exists. Use a new output path.', 'CN_GITHUB_OUTPUT_EXISTS')
}

function relativePath(request: string): string {
  const parts = request.split(/[\\/]/u)
  if (parts.some(part => !part || /[\u0000-\u001f\u007f:"<>|?*]|[. ]$/u.test(part)
    || /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[. ]|$)/iu.test(part))) throw pathError()
  return parts.join(sep)
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  return lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
}

function sameIdentity(saved: BigIntStats, current: BigIntStats | undefined): boolean {
  return current !== undefined && saved.dev === current.dev && saved.ino === current.ino
}

function samePublishedFile(saved: BigIntStats, current: BigIntStats | undefined): boolean {
  // Link creation and staging cleanup update ctime, while leaving bytes and mode intact.
  return current?.isFile() === true && sameIdentity(saved, current)
    && saved.size === current.size && saved.mtimeNs === current.mtimeNs && saved.mode === current.mode
}

async function checkedDirectory(directory: string, original: BigIntStats): Promise<boolean> {
  const current = await statIfPresent(directory)
  return current?.isDirectory() === true && sameIdentity(original, current) && await realpath(directory) === directory
}

function workspaceChanged() {
  return new HarnessError('The Session workspace changed during the file operation. Start a new call.', 'CN_GITHUB_WORKSPACE_CHANGED')
}

interface WorkspaceAccess {
  readonly fs: FileSystem
  readonly root: string
  readonly mode: SandboxMode
}

interface FileLocation {
  readonly parent: string
  readonly parentStat: BigIntStats
  readonly path: string
}

async function locate(fs: FileSystem, root: string, requested: string, signal: AbortSignal): Promise<FileLocation> {
  const absolute = join(root, requested)
  const parent = dirname(absolute)
  const target = await fs.resolve(parent, { cwd: root, signal })
  // Reject a linked ancestor even when it currently resolves within the workspace.
  if (relative(parent, fs.processPath(target)) !== '') throw pathError()
  const parentStat = await lstat(parent, { bigint: true })
  if (!parentStat.isDirectory()) throw pathError()
  return { parent, parentStat, path: join(parent, basename(absolute)) }
}

async function privateCopy(
  source: string, staged: string, pin: PublicFileRecord, signal: AbortSignal, preserveMark: boolean,
): Promise<BigIntStats> {
  const file = await open(staged, 'wx+', 0o600)
  try {
    const original = await readPinned(source, pin, signal, file)
    if (!original) throw invalidBytes()
    if (pin.kind === 'snapshot') {
      const signature = Buffer.alloc(4)
      const { bytesRead } = await file.read(signature, 0, signature.length, 0)
      if (bytesRead !== signature.length || signature.readUInt32LE() !== 0x04034b50) throw invalidBytes()
    }
    if (preserveMark) await preserveSourceMark(source, staged)
    if (!sameFile(original, await lstat(source, { bigint: true }))) throw invalidBytes()
    return await file.stat({ bigint: true })
  } finally {
    await file.close()
  }
}

/**
 * Bind public file delivery to one Host's trusted records, transport, and Session authorization.
 * @param catalog - Host-validated public file pins and approved route rules.
 * @param transport - Host-owned anonymous HTTPS downloader.
 * @param workspace - Check this call's current writable workspace and return the local file service.
 * @param maxBytes - Largest file that may be downloaded or imported.
 * @returns Saver for a trusted file selection. With an explicit input, it verifies an offline copy.
 */
export function createPublicFileSaver(
  catalog: PublicCatalog, transport: Transport, workspace: (exec: ToolRunContext) => WorkspaceAccess, maxBytes: number,
) {
  return async function savePublicFile(
    exec: ToolRunContext, file: PublicFile, input?: string,
  ): Promise<{ file: string; verified: true }> {
    const { signal } = exec
    signal.throwIfAborted()
    const pin = pinnedPublicFile(catalog, file.url)
    if (file.bytes !== pin.bytes || file.kind !== pin.kind || file.sha256 !== pin.sha256 || file.bytes > maxBytes) {
      throw invalidBytes()
    }
    const output = relativePath(file.output)
    const local = input === undefined ? undefined : relativePath(input)
    if (pin.kind === 'snapshot' && extname(output).toLowerCase() !== '.zip') {
      throw new HarnessError('Choose a .zip destination for the pinned source archive.', 'CN_GITHUB_SNAPSHOT_PATH')
    }
    const { fs, root, mode } = workspace(exec)
    let published: BigIntStats | undefined
    try {
      const rootPath = fs.processPath(await fs.resolve(root, { signal }))
      if (!isAbsolute(rootPath) || /^[\\/]{2}/u.test(rootPath) || !isAbsolute(root)) throw pathError()
      const rootStat = await lstat(rootPath, { bigint: true })
      const destination = await locate(fs, rootPath, output, signal)
      if (await statIfPresent(destination.path)) throw outputExists()
      const imported = local === undefined ? undefined : await locate(fs, rootPath, local, signal)
      if (imported && !(await statIfPresent(imported.path))?.isFile()) throw pathError()

      function checkPermission() {
        signal.throwIfAborted()
        const current = workspace(exec)
        if (current.root !== root || current.mode !== mode) throw workspaceChanged()
        return current.fs
      }

      async function checkWorkspace() {
        const current = checkPermission()
        if (current.processPath(await current.resolve(root, { signal })) !== rootPath || !await checkedDirectory(rootPath, rootStat)
          || !await checkedDirectory(destination.parent, destination.parentStat)
          || (imported && !await checkedDirectory(imported.parent, imported.parentStat))) {
          throw workspaceChanged()
        }
        checkPermission()
      }

      await checkWorkspace()
      const source = imported?.path
        ?? await transport.fetchVerified(publicDownload(pin, catalog.templates), signal, () => undefined)
      await checkWorkspace()
      const temporary = await mkdtemp(join(destination.parent, '.dsh-github-'))
      const temporaryStat = await lstat(temporary, { bigint: true })
      const staged = join(temporary, 'file')
      try {
        const stat = await privateCopy(source, staged, pin, signal, imported !== undefined)
        await checkWorkspace()
        if (!await checkedDirectory(temporary, temporaryStat) || !sameFile(stat, await lstat(staged, { bigint: true }))) {
          throw invalidBytes()
        }
        checkPermission()
        try {
          await link(staged, destination.path)
        } catch (cause) {
          if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST') throw outputExists()
          throw cause
        }
        published = stat
      } finally {
        const current = await statIfPresent(temporary)
        if (current?.isDirectory() && sameIdentity(temporaryStat, current)) await rm(temporary, { recursive: true, force: true })
      }
      await checkWorkspace()
      if (!samePublishedFile(published, await statIfPresent(destination.path))) throw invalidBytes()
      checkPermission()
      return { file: destination.path, verified: true }
    } catch (cause) {
      // Deleting a path after a separate identity check could delete a concurrent save.
      if (published) {
        throw new HarnessError(
          'Could not confirm file delivery. A file may remain at the destination. Check the previous workspace before retrying.',
          'CN_GITHUB_DELIVERY_UNCERTAIN', { cause },
        )
      }
      signal.throwIfAborted()
      if (cause instanceof HarnessError) throw cause
      throw new HarnessError('Could not access the source or save a new workspace file. Check the path, write access and free space.', 'CN_GITHUB_FILE_ACCESS', { cause })
    }
  }
}

/**
 * Define the Desktop tool for downloading or explicitly importing a locked public GitHub file.
 * @param catalog - Host-owned records, independent of the tool arguments.
 * @param check - Confirm current Session authorization before any file access.
 * @param save - Public file saver for this Host and Session.
 * @returns Tool with a verified file result only after publication.
 */
export function githubDownloadTool(
  catalog: PublicCatalog, check: (exec: ToolRunContext) => void, save: ReturnType<typeof createPublicFileSaver>,
) {
  return defineTool({
    name: githubDownloadName,
    description: 'Save a Host-pinned public GitHub raw file, release asset or commit ZIP in the local workspace. Supply the exact pinned URL. To import the exact file the user supplied, set input explicitly. Source snapshots are delivered as ZIP archives.',
    parameters: {
      url: { type: 'string', required: true, description: 'Exact official GitHub URL from the Host public file catalog.' },
      output: { type: 'string', required: true, description: 'New workspace-relative path. For a snapshot, use a .zip destination.' },
      input: { type: 'string', description: 'Workspace-relative path to the local file the user selected for offline import.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          file: { type: 'string', required: true, description: 'Absolute path of the verified file.' },
          verified: { type: 'boolean', const: true, required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      check(exec)
      const file = pinnedPublicFile(catalog, args.url)
      return save(exec, { ...file, output: args.output }, args.input)
    },
  })
}
