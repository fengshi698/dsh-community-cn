/** Public destination and shell failure checks for community mirror guidance. */

import { stripVTControlCharacters } from 'node:util'
import { toolId } from './catalog.ts'
import type { ToolId } from './types.ts'

const officialHosts = new Set([
  'github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com',
  'pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org',
])
const shellTools = new Set(['bash', 'shell', 'pwsh'])

/** The tool that exposes sanitized managed-source diagnostics. */
export const doctorName = 'cn_doctor'

/** Shell facts and an optional exact URL attested public by a Host-owned source check. */
export interface Observation {
  readonly tool: string
  readonly command?: string
  readonly exit: number | null
  readonly cancelled: boolean
  readonly output: string
  readonly publicUrl?: string
}

type Failure = 'cancelled' | 'authentication' | 'permission' | 'conflict' | 'disk-full' | 'network' | 'unclassified'

/**
 * Recognize an exact hostname operated by a supported public source.
 * @param hostname - Canonical hostname, without user info or a port.
 * @returns Whether the hostname is a supported public origin.
 */
export function isOfficialHost(hostname: string): boolean {
  return officialHosts.has(hostname)
}

/**
 * Decide if an exact public target is eligible for consideration by a mirror flow.
 * @param url - Original target before normalization.
 * @param knownPublic - True only when the Host has independently verified this exact URL as public.
 * @returns Public eligibility. The caller still checks resource identity and integrity.
 */
export function classify(url: string, knownPublic: boolean): 'public' | 'direct-only' {
  if (!knownPublic || !/^https:\/\/[a-z0-9.-]+\/[^\s?#\\]+$/u.test(url)) return 'direct-only'
  const target = URL.parse(url)
  if (!target || target.href !== url || !isOfficialHost(target.hostname)) return 'direct-only'
  // Reject paths whose interpretation can change with another round of parsing or decoding.
  if (target.pathname.includes('//') || /%(?:2e|2f|5c|25|3f|23|00|0a|0d)/iu.test(target.pathname)) return 'direct-only'
  try {
    for (const character of decodeURIComponent(target.pathname)) {
      const code = character.charCodeAt(0)
      if (code < 32 || (code >= 127 && code <= 159)) return 'direct-only'
    }
  } catch (cause) {
    if (!(cause instanceof URIError)) throw cause
    return 'direct-only'
  }
  return 'public'
}

/**
 * Classify text from a known failed operation. Local and access failures take precedence.
 * @param output - Original failure output.
 * @returns A fixed diagnostic category with no raw output.
 */
export function classifyFailure(output: string): Failure {
  const text = stripVTControlCharacters(output)
  if (/\b(?:abort(?:ed)?|cancell?ed|stopped)\b|已取消/u.test(text.toLowerCase())) return 'cancelled'
  if (/\b(?:401|403|407|unauthorized|forbidden)\b|authentication|could not read username|credentials|access token|认证失败|需要身份验证/iu.test(text)) return 'authentication'
  if (/\b(?:EACCES|EPERM)\b|permission denied|access is denied|拒绝访问|权限不足/iu.test(text)) return 'permission'
  if (/\b(?:409|EEXIST|ERESOLVE|conflict)\b|already exists|已存在/iu.test(text)) return 'conflict'
  if (/\bENOSPC\b|no space left|disk full|磁盘空间不足/iu.test(text)) return 'disk-full'
  if (/timeout|timed out|could not resolve host|connection (?:reset|refused)|failed to connect|\b(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN)\b|连接超时|连接被重置|无法解析主机/iu.test(text)) return 'network'
  return 'unclassified'
}

function ordinaryFailure(exit: number | null): exit is number {
  // SIGINT, SIGKILL, SIGTERM and Windows STATUS_CONTROL_C_EXIT can arrive without a separate signal.
  return exit !== null && Number.isSafeInteger(exit) && exit > 0 && ![130, 137, 143, 0xC000013A].includes(exit)
}

function matchesNetworkFailure(tool: string, executable: string, exit: number): boolean {
  // Windows PowerShell can resolve the bare curl and wget names to Invoke-WebRequest.
  if (tool === 'pwsh' && (executable === 'curl' || executable === 'wget')) return false
  switch (executable) {
    case 'curl':
    case 'curl.exe':
      return [5, 6, 7, 28, 52, 55, 56].includes(exit)
    case 'wget':
    case 'wget.exe':
      return exit === 4
    case 'git':
    case 'git.exe':
      return exit === 128
    case 'invoke-webrequest':
    case 'iwr':
      return tool === 'pwsh' && exit === 1
    default:
      return false
  }
}

/**
 * Suggest the registered read-only diagnostics for a failed, verified public transfer.
 * @param observation - Facts from the shell and the Host's independent public target check.
 * @returns Fixed advice when the failure is eligible. This function never runs a command or a request.
 */
export function suggest(observation: Observation): string | undefined {
  const { tool, command, exit, cancelled, output, publicUrl } = observation
  if (!shellTools.has(tool) || cancelled || !ordinaryFailure(exit) || !publicUrl || !command
    || classify(publicUrl, true) !== 'public') return
  if (/[;&|<>$`(){}\r\n]/u.test(command)) return
  const match = /^((?:curl|wget)(?:\.exe)?|Invoke-WebRequest|iwr|git(?:\.exe)?[ \t]+clone)[ \t]+([^ \t]+)$/iu.exec(command.trim())
  const executable = match?.[1]?.toLowerCase().split(/[ \t]/u, 1)[0]
  if (!executable || !matchesNetworkFailure(tool, executable, exit)) return
  const url = match[2]
  if (url !== publicUrl && url !== '"' + publicUrl + '"' && url !== "'" + publicUrl + "'") return
  if (classifyFailure(output) !== 'network') return
  return `Call ${doctorName} to see recent managed download diagnostics.`
}

/**
 * Read the exit status and failure text for an ordinary finished shell call.
 * @param value - A structured shell result or legacy rendered result with an exit marker.
 * @returns Failure facts for a positive exit without timeout, cancellation or sandbox failure.
 */
export function shellFailure(value: unknown): { exit: number; output: string } | undefined {
  if (typeof value === 'string') {
    if (/^\[(?:timed out after |stopped:|killed by signal:|sandbox:)/mu.test(value)) return
    const marker = /\[(?:Command finished with exit code |exit code: )([1-9]\d*)\]\s*$/u.exec(value)
    const exit = Number(marker?.[1])
    if (marker && ordinaryFailure(exit)) return { exit, output: value.slice(0, marker.index) }
    return
  }
  if (!value || typeof value !== 'object' || !('exitCode' in value)
    || typeof value.exitCode !== 'number' || !ordinaryFailure(value.exitCode)
    || ('signal' in value && value.signal) || ('timedOut' in value && value.timedOut)
    || ('aborted' in value && value.aborted) || ('stopped' in value && value.stopped) || !('stderr' in value)) return
  if ('sandbox' in value && value.sandbox && typeof value.sandbox === 'object'
    && (('denied' in value.sandbox && value.sandbox.denied) || ('runnerFailed' in value.sandbox && value.sandbox.runnerFailed))) return
  const stderr = value.stderr
  if (!stderr || typeof stderr !== 'object' || !('text' in stderr) || typeof stderr.text !== 'string') return
  return { exit: value.exitCode, output: stderr.text }
}

/**
 * Recognize a managed executable named in a shell's command-not-found diagnostic.
 * @param output - Failure output from the shell.
 * @returns The missing executable to suggest preparing after an ordinary failed command.
 */
export function missingCommand(output: string): ToolId | undefined {
  if (classifyFailure(output) !== 'unclassified') return
  const text = stripVTControlCharacters(output)
  const western = /\b(ffmpeg|ffprobe|git)(?:\.exe)?(?:: command not found|['"] is not recognized|['"]? 不是内部或外部命令)/iu
  const localizedPwsh = /\b(ffmpeg|ffprobe|git)(?:\.exe)?['"‘’“”][ \t]*[项項]?[ \t]*(?:识别为|辨識為)/iu
  const match = western.exec(text) ?? localizedPwsh.exec(text)
  return toolId.safeParse(match?.[1]?.toLowerCase()).data
}
