/** Clone an independently pinned public GitHub repository in the caller's approved workspace. */

import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rmdir, unlink } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { PublicCatalog } from './catalog.ts'
import { publishDirectory, sameDirectory } from './publish-directory.ts'
import { gitEnvironment } from './resolve.ts'
import type { Run } from './run.ts'
import { missing, sameFile } from './store.ts'
import type { Ready } from './types.ts'

/** Public clone tool name shared by the executor and Session approval. */
export const githubCloneName = 'cn_github_clone'

/** Exact public GitHub identity and optional new workspace-relative destination. */
export interface Repo {
  owner: string
  name: string
  commit: string
  dir?: string
}

interface CloneTarget {
  readonly url: string
  readonly snapshot: string
  readonly dir: string
}

function pathError(): HarnessError {
  return new HarnessError('Choose a new directory inside the current workspace with an existing regular parent directory.', 'CN_GITHUB_PATH_INVALID')
}

function outputExists(): HarnessError {
  return new HarnessError('The destination already exists. Choose a new directory.', 'CN_GITHUB_OUTPUT_EXISTS')
}

/**
 * Verify a repository selection against the exact independent snapshot pin for that repository and commit.
 * @param github - Host-owned trusted public catalog.
 * @param repo - GitHub repository, exact commit and optional local path.
 * @returns Official Git URL, independently pinned source ZIP URL, and relative clone destination.
 */
export function publicCloneTarget(github: PublicCatalog, repo: Repo): CloneTarget {
  const { owner, name, commit, dir = name } = repo
  const snapshot = 'https://codeload.github.com/' + owner + '/' + name + '/zip/' + commit
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu.test(owner) || !/^[a-z\d_.-]{1,100}$/iu.test(name)
    || name === '.' || name === '..' || !/^[a-f\d]{40}$/u.test(commit) || github.files.get(snapshot)?.kind !== 'snapshot') {
    throw new HarnessError('Choose an exact repository and commit from the Host public catalog.', 'CN_GITHUB_REPO_UNPINNED')
  }
  const parts = dir.split(/[\\/]/u)
  if (parts.some(part => !part || /[\u0000-\u001f\u007f:"<>|?*]|[. ]$/u.test(part)
    || /^(?:\.git|\.?git~\d+)$/iu.test(part)
    || /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[. ]|$)/iu.test(part))) throw pathError()
  return { url: 'https://github.com/' + owner + '/' + name + '.git', snapshot, dir: parts.join(sep) }
}

function statIfPresent(path: string) {
  return lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (missing(cause)) return undefined
    throw cause
  })
}

async function removeEmptyDirectory(path: string): Promise<void> {
  await rmdir(path).catch((cause: unknown) => {
    if (missing(cause) || (cause instanceof Error && 'code' in cause && (cause.code === 'ENOTEMPTY' || cause.code === 'EEXIST'))) return
    throw cause
  })
}

interface CloneWorkspace {
  readonly fs: FileSystem
  readonly root: string
  readonly mode: SandboxMode
}

function workspaceChanged(): HarnessError {
  return new HarnessError('The approved Session workspace changed. Start a new clone call.', 'CN_GITHUB_WORKSPACE_CHANGED')
}

function unverified(): HarnessError {
  return new HarnessError('Could not verify the new repository checkout and its official origin URLs.', 'CN_GITHUB_CLONE_UNVERIFIED')
}

function noGit(snapshot: string): HarnessError {
  return new HarnessError(
    'No trusted local Git installation is available. Offer the user this explicit alternative: Source snapshot, no Git history. '
    + 'If they choose it, call cn_github_download for ' + snapshot + ' with a new .zip destination.',
    'GIT_UNAVAILABLE',
  )
}

function gitOptions(emptyConfig: string): string[] {
  return [
    // A regular file at hooksPath makes every hook path unavailable.
    'core.hooksPath=' + emptyConfig, 'init.templateDir=', 'credential.helper=', 'credential.interactive=false',
    'http.sslVerify=true', 'http.followRedirects=false', 'http.proxy=', 'http.extraHeader=',
    'protocol.allow=never', 'protocol.https.allow=always',
    'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'transfer.fsckObjects=true',
  ].flatMap(setting => ['-c', setting])
}

const permittedConfig = new Set([
  'core.repositoryformatversion', 'core.filemode', 'core.bare', 'core.logallrefupdates',
  'core.ignorecase', 'core.precomposeunicode', 'core.symlinks',
  'remote.origin.url', 'remote.origin.fetch',
])

function checkLocalConfig(config: string, url: string): void {
  const entries = config.split('\0')
  if (entries.pop() !== '' || entries.some((entry) => {
    const [key, value] = entry.split('\n', 2)
    if (!key || !value) return true
    if (key === 'remote.origin.url') return value !== url
    if (key === 'remote.origin.fetch') return value !== '+refs/heads/*:refs/remotes/origin/*'
    return !permittedConfig.has(key) && !/^branch\..+\.(?:remote|merge)$/u.test(key)
  })) throw unverified()
}

/**
 * Bind clone execution to one Host's public pins and approved local Session capabilities.
 * @param github - Independent public file pins. Git routes are restricted to official HTTPS.
 * @param workspace - Resolve the current writable Session policy and local file service.
 * @param prepare - Prepare a trusted Git installation using the operation's isolated runner.
 * @param sessionRun - Obtain an isolated subprocess runner for this Session.
 * @returns Cloner that verifies a detached checkout and publishes a new workspace directory.
 */
export function createPublicCloner(
  github: PublicCatalog, workspace: (exec: ToolRunContext) => CloneWorkspace,
  prepare: (signal: AbortSignal, run: Run) => Promise<Ready>, sessionRun: (exec: ToolRunContext) => Run,
) {
  return async function clonePublic(exec: ToolRunContext, repo: Repo): Promise<{ dir: string; commit: string }> {
    const { signal } = exec
    signal.throwIfAborted()
    const target = publicCloneTarget(github, repo)
    const { fs, root, mode } = workspace(exec)
    let published: { checkout: BigIntStats; config: BigIntStats; head: BigIntStats } | undefined
    try {
      const rootPath = fs.processPath(await fs.resolve(root, { signal }))
      if (!isAbsolute(root) || !isAbsolute(rootPath) || /^[\\/]{2}/u.test(rootPath)) throw pathError()
      const rootStat = await lstat(rootPath, { bigint: true })
      const destination = join(rootPath, target.dir)
      const parent = dirname(destination)
      if (parent.includes(delimiter) || relative(parent, fs.processPath(await fs.resolve(parent, { cwd: rootPath, signal }))) !== '') throw pathError()
      const parentStat = await lstat(parent, { bigint: true })
      if (!rootStat.isDirectory() || !parentStat.isDirectory()) throw pathError()
      if (await statIfPresent(destination)) throw outputExists()

      function permission() {
        signal.throwIfAborted()
        const current = workspace(exec)
        if (current.root !== root || current.mode !== mode) throw workspaceChanged()
      }

      async function checkWorkspace() {
        permission()
        if (fs.processPath(await fs.resolve(root, { signal })) !== rootPath
          || !sameDirectory(rootStat, await statIfPresent(rootPath))
          || !sameDirectory(parentStat, await statIfPresent(parent))
          || await realpath(parent) !== parent) throw workspaceChanged()
        permission()
      }

      await checkWorkspace()
      const temporary = await mkdtemp(join(parent, '.dsh-clone-'))
      const temporaryStat = await lstat(temporary, { bigint: true })
      const control = join(temporary, 'control')
      const emptyConfig = join(temporary, 'empty-config')
      let controlStat: BigIntStats | undefined
      let emptyConfigStat: BigIntStats | undefined
      let checkout: string | undefined
      let checkoutStat: BigIntStats | undefined
      try {
        await checkWorkspace()
        await mkdir(control, { mode: 0o700 })
        controlStat = await lstat(control, { bigint: true })
        const configFile = await open(emptyConfig, 'wx', 0o600)
        try {
          emptyConfigStat = await configFile.stat({ bigint: true })
          if (emptyConfigStat.size !== 0n) throw workspaceChanged()
        } finally { await configFile.close() }
        const run = sessionRun(exec)
        const env = gitEnvironment(control, emptyConfig, parent)
        const options = gitOptions(emptyConfig)
        async function runGit(exe: string, args: readonly string[], processSignal = signal) {
          await checkWorkspace()
          if (!sameDirectory(temporaryStat, await statIfPresent(temporary))
            || await realpath(temporary) !== temporary
            || !controlStat || !sameDirectory(controlStat, await statIfPresent(control))
            || !emptyConfigStat || !sameFile(emptyConfigStat, await lstat(emptyConfig, { bigint: true }))
            || (await readdir(control)).length !== 0) throw workspaceChanged()
          permission()
          return run(exe, [...options, ...args], temporary, env, processSignal)
        }

        const probe: Run = (exe, args, _cwd, _env, processSignal) => runGit(exe, args, processSignal)
        const ready = await prepare(signal, probe).catch((cause: unknown) => {
          if (cause instanceof HarnessError && ['MANAGED_TOOL_UNAVAILABLE', 'MANAGED_DOWNLOAD_UNAVAILABLE'].includes(cause.code)) throw noGit(target.snapshot)
          throw cause
        })
        checkout = await mkdtemp(join(temporary, 'checkout-'))
        checkoutStat = await lstat(checkout, { bigint: true })
        const clone = await runGit(ready.exe, ['clone', '--no-checkout', '--no-recurse-submodules', '--origin', 'origin', '--', target.url, checkout])
        if (clone.code !== 0) {
          throw new HarnessError('Git could not clone the pinned public repository from github.com over HTTPS.', 'CN_GITHUB_CLONE_FAILED')
        }

        const gitDir = join(checkout, '.git')
        const configPath = join(gitDir, 'config')
        const gitStat = await lstat(gitDir, { bigint: true })
        const configStat = await lstat(configPath, { bigint: true })
        if (!sameDirectory(checkoutStat, await statIfPresent(checkout))
          || !gitStat.isDirectory() || !configStat.isFile()) throw unverified()
        const config = await runGit(ready.exe, ['config', '--file', configPath, '--no-includes', '--null', '--list'])
        if (config.code !== 0) throw unverified()
        checkLocalConfig(config.out, target.url)

        async function command(...args: string[]) {
          if (!checkout || !checkoutStat || !sameDirectory(checkoutStat, await statIfPresent(checkout))
            || !sameDirectory(gitStat, await statIfPresent(gitDir))
            || !sameFile(configStat, await lstat(configPath, { bigint: true }))) throw unverified()
          return runGit(ready.exe, ['--git-dir=' + gitDir, '--work-tree=' + checkout, ...args])
        }

        const pin = await command('rev-parse', '--verify', repo.commit + '^{commit}')
        if (pin.code !== 0 || pin.out.trim() !== repo.commit) {
          throw new HarnessError(
            'The public repository did not supply the trusted commit. Choose the exact pinned source or retry later.',
            'CN_GITHUB_COMMIT_UNAVAILABLE',
          )
        }
        if ((await command('checkout', '--detach', '--no-recurse-submodules', repo.commit)).code !== 0) throw unverified()
        const headPath = join(gitDir, 'HEAD')
        const headStat = await lstat(headPath, { bigint: true })
        if (!headStat.isFile() || headStat.size !== 41n || await readFile(headPath, 'utf8') !== repo.commit + '\n') throw unverified()
        const fetch = await command('remote', 'get-url', '--all', 'origin')
        const push = await command('remote', 'get-url', '--push', '--all', 'origin')
        if (fetch.code !== 0 || fetch.out.trim() !== target.url
          || push.code !== 0 || push.out.trim() !== target.url
          || !sameFile(configStat, await lstat(configPath, { bigint: true }))) throw unverified()

        await checkWorkspace()
        if (!sameFile(headStat, await lstat(headPath, { bigint: true }))) throw unverified()
        permission()
        const moved = publishDirectory(
          { path: temporary, stat: temporaryStat }, { path: checkout, stat: checkoutStat }, { path: parent, stat: parentStat }, destination,
        )
        if (!moved) throw outputExists()
        published = { checkout: checkoutStat, config: configStat, head: headStat }
      } finally {
        if (sameDirectory(parentStat, await statIfPresent(parent)) && await realpath(parent) === parent
          && sameDirectory(temporaryStat, await statIfPresent(temporary))) {
          if (!published && checkout && checkoutStat && sameDirectory(checkoutStat, await statIfPresent(checkout))) {
            // The directory identity verifies the container. Its entries may include concurrent writes.
            await removeEmptyDirectory(checkout)
          }
          const config = emptyConfigStat && await statIfPresent(emptyConfig)
          if (emptyConfigStat && config && sameFile(emptyConfigStat, config)) await unlink(emptyConfig)
          if (controlStat && sameDirectory(controlStat, await statIfPresent(control))) await removeEmptyDirectory(control)
          await removeEmptyDirectory(temporary)
        }
      }
      await checkWorkspace()
      if (!sameDirectory(published.checkout, await statIfPresent(destination))
        || !sameFile(published.config, await lstat(join(destination, '.git', 'config'), { bigint: true }))
        || !sameFile(published.head, await lstat(join(destination, '.git', 'HEAD'), { bigint: true }))) throw unverified()
      permission()
      return { dir: destination, commit: repo.commit }
    } catch (cause) {
      if (published) {
        throw new HarnessError(
          'Could not confirm clone delivery. A directory may remain at the destination. Check the previous workspace before retrying.',
          'CN_GITHUB_DELIVERY_UNCERTAIN', { cause },
        )
      }
      signal.throwIfAborted()
      if (cause instanceof HarnessError) throw cause
      throw new HarnessError('Could not prepare or save a new workspace directory. Check the path, write access and free space.', 'CN_GITHUB_CLONE_ACCESS', { cause })
    }
  }
}

/**
 * Define public GitHub clone for the community Desktop Host.
 * @param check - Confirm the tool call is currently approved.
 * @param clonePublic - Run the verified public clone in the approved workspace.
 * @returns Tool with the destination and detached commit after successful delivery.
 */
export function githubCloneTool(check: (exec: ToolRunContext) => void, clonePublic: ReturnType<typeof createPublicCloner>) {
  return defineTool({
    name: githubCloneName,
    description: 'Clone a Host-pinned public GitHub repository over HTTPS with a trusted Git installation. Download and verify Git if needed. Check out the exact commit in a new directory. If Git is unavailable, ask whether the user wants a source snapshot with no Git history.',
    parameters: {
      owner: { type: 'string', required: true, description: 'GitHub owner in the Host public catalog.' },
      name: { type: 'string', required: true, description: 'GitHub repository name in the Host public catalog.' },
      commit: { type: 'string', required: true, description: 'Exact 40-character commit from the Host public catalog.' },
      dir: { type: 'string', description: 'New workspace-relative directory. Defaults to the repository name.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          dir: { type: 'string', required: true, description: 'Absolute path of the newly published repository.' },
          commit: { type: 'string', required: true, description: 'Exact commit checked out as detached HEAD.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute(args, exec) {
      check(exec)
      return clonePublic(exec, args)
    },
  })
}
