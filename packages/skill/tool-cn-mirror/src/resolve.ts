/** Per-process path selection and explicit command invocations for persistent shells. */

import { posix, win32 } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Ready } from './types.ts'

/**
 * Build an explicit configuration and credential environment for an anonymous Git session.
 * @param control - Empty, private configuration directory for this Git operation.
 * @param emptyConfig - Absolute path to this operation's empty Git configuration file.
 * @param ceiling - Existing canonical parent of Git's initial working directory.
 * @returns Environment entries for an isolated managed subprocess. The runner clears all ambient entries.
 */
export function gitEnvironment(control: string, emptyConfig: string, ceiling: string): NodeJS.ProcessEnv {
  const windows = process.platform === 'win32'
  const systemRoot = windows && /^[a-z]:\\Windows$/iu.test(process.env.SystemRoot ?? '') ? process.env.SystemRoot : undefined
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, Path: win32.join(systemRoot, 'System32') } : {}),
    // The macOS Session provider starts the platform sandbox-exec from this system directory.
    ...(process.platform === 'darwin' ? { PATH: '/usr/bin' } : {}),
    HOME: control,
    USERPROFILE: control,
    XDG_CONFIG_HOME: control,
    TMPDIR: control,
    TMP: control,
    TEMP: control,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_SYSTEM: emptyConfig,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: ceiling,
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
  }
}

/**
 * Prepend only the checked tool directory, retaining absolute search directories in order.
 * @param tool - Executable verified by the Host.
 * @param parent - Source of search paths. No other variables are copied.
 * @param workspaceRoot - Active Session directory to exclude together with its descendants.
 * @returns A single path override for the child process.
 */
export function toolEnv(tool: Pick<Ready, 'exe'>, parent: NodeJS.ProcessEnv, workspaceRoot?: string): NodeJS.ProcessEnv {
  const windows = /^[a-z]:[\\/]/iu.test(tool.exe)
  const path = windows ? win32 : posix
  const directory = path.dirname(tool.exe)
  if (!path.isAbsolute(tool.exe) || directory.includes(path.delimiter) || tool.exe === '/usr/bin/git') {
    throw new HarnessError('The executable cannot be added to the child search path.', 'MANAGED_TOOL_INVALID_PATH')
  }
  const normalize = (dir: string) => windows ? path.resolve(dir).toLowerCase() : path.resolve(dir)
  const seen = new Set<string>([normalize(process.cwd())])
  const workspace = workspaceRoot === undefined ? undefined : normalize(workspaceRoot)
  function excluded(key: string): boolean {
    if (seen.has(key)) return true
    if (workspace === undefined) return false
    const relative = path.relative(workspace, key)
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  }
  if (excluded(normalize(directory))) {
    throw new HarnessError('Refusing a tool in the current directory or Session workspace.', 'MANAGED_TOOL_INVALID_PATH')
  }
  const directories: string[] = []
  function append(dir: string): void {
    if (windows ? !/^[a-z]:[\\/]/iu.test(dir) : !path.isAbsolute(dir)) return
    const key = normalize(dir)
    if (excluded(key)) return
    seen.add(key)
    directories.push(dir)
  }
  append(directory)
  for (const [key, value] of Object.entries(parent)) {
    if ((windows ? key.toUpperCase() : key) !== 'PATH') continue
    value?.split(path.delimiter).forEach(append)
  }
  return { [windows ? 'Path' : 'PATH']: directories.join(path.delimiter) }
}

/**
 * Quote one executable path as an argument to a shell lookup.
 * @param value - Verified executable or argument.
 * @param shell - Shell receiving the literal.
 * @returns A single quoted word.
 */
export function shellWord(value: string, shell: string): string {
  return shell === 'pwsh' ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'"
}

/**
 * Quote a verified executable without evaluating the path as a script.
 * @param ready - Checked installation from the Host store.
 * @param shell - Shell used for the next invocation.
 * @returns A command prefix accepting separate arguments.
 */
export function invocation(ready: Ready, shell: string): string {
  const { exe } = ready
  const quote = (value: string) => shellWord(value, shell)
  const command = (shell === 'pwsh' ? '& ' : '') + quote(exe)
  if (ready.origin !== 'managed' || ready.id !== 'git') return command
  const windows = /^[a-z]:[\\/]/iu.test(exe)
  const bin = (windows ? win32 : posix).dirname(exe)
  const prefix = command + ' ' + quote('--exec-path=' + bin.replaceAll('\\', '/'))
  if (!windows) return prefix
  const ca = win32.join(bin, '../etc/ssl/certs/ca-bundle.crt').replaceAll('\\', '/')
  return prefix + ' -c ' + quote('http.sslCAInfo=' + ca)
}
