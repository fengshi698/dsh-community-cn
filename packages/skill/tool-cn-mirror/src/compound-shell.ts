/**
 * Quote-aware top-level compound shell command splitter (`&&`, `;`, newlines) with virtual `cd` directory tracking
 * so multi-step shell invocations can receive per-segment package, download, and ecosystem mirror routing safely.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

/** One top-level segment in a compound shell command. */
export interface CompoundShellSegment {
  /** Leading horizontal whitespace before the segment body. */
  readonly leading: string
  /** Trimmed command body of this segment. */
  readonly body: string
  /** Trailing horizontal whitespace before the separator. */
  readonly trailing: string
  /** Exact separator following this segment (`&&`, `;`, `\n`, `\r\n`, or `''` for the final segment). */
  readonly separator: string
  /** Whether this segment contains an unquoted pipe `|` or redirection `<` / `>`. */
  readonly hasPipeOrRedirect: boolean
  /** Virtual working directory at the start of this segment when known. */
  readonly cwd: string | undefined
  /** Nearest existing ancestor of {@link cwd} on disk when an earlier `mkdir && cd` has not run yet. */
  readonly existingCwd: string | undefined
}

const CD_SEGMENT = /^(?:cd|Set-Location|Push-Location)[ \t]+(?:-LiteralPath[ \t]+|-Path[ \t]+|--[ \t]+)?(.+)$/iu

function unquoteSimplePath(raw: string, shell: 'bash' | 'pwsh'): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '-') return undefined
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1)
    if (shell === 'pwsh') return inner.replaceAll("''", "'")
    return inner.includes("'") ? undefined : inner
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1)
    if (/[$`\\]/u.test(inner)) return undefined
    return inner
  }
  if (/[\s'"$&|;<>()`]/u.test(trimmed)) return undefined
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || (shell === 'pwsh' && trimmed.startsWith('~\\'))) {
    return resolve(homedir(), trimmed.slice(2))
  }
  return trimmed
}

function advanceCwd(currentCwd: string | undefined, body: string, shell: 'bash' | 'pwsh'): string | undefined {
  if (currentCwd === undefined) return undefined
  const match = CD_SEGMENT.exec(body)
  if (!match) return currentCwd
  const target = unquoteSimplePath(match[1] ?? '', shell)
  if (target === undefined) return undefined
  return isAbsolute(target) ? target : resolve(currentCwd, target)
}

function nearestExistingDir(dir: string | undefined): string | undefined {
  if (dir === undefined) return undefined
  let cursor = dir
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(cursor)) return cursor
    const parent = resolve(cursor, '..')
    if (parent === cursor) break
    cursor = parent
  }
  return undefined
}

/**
 * Split a shell command into top-level `&&`, `;`, or newline-separated segments when free of subshells, heredocs,
 * background `&`, logical `||`, and command substitutions.
 * @param command - Raw shell command string.
 * @param shell - Target shell dialect (`bash` or `pwsh`).
 * @param initialCwd - Starting working directory when known.
 * @returns Ordered segments, or `undefined` when the command is single-segment or uses unsupported shell constructs.
 */
export function splitCompoundShellCommand(
  command: string,
  shell: 'bash' | 'pwsh',
  initialCwd: string | undefined,
): CompoundShellSegment[] | undefined {
  if (!/[;&\r\n]/u.test(command)) return undefined
  if (command.includes('<<')) return undefined

  const rawSegments: { slice: string; separator: string; hasPipeOrRedirect: boolean }[] = []
  let quote: "'" | '"' | undefined
  let start = 0
  let hasPipeOrRedirect = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    if (quote === "'") {
      if (shell === 'pwsh' && ch === "'" && command[i + 1] === "'") {
        i++
        continue
      }
      if (ch === "'") quote = undefined
      continue
    }
    if (quote === '"') {
      if (shell === 'bash' && ch === '\\') {
        i++
        continue
      }
      if (shell === 'pwsh' && ch === '`') {
        i++
        continue
      }
      if (shell === 'bash' && (ch === '`' || (ch === '$' && command[i + 1] === '('))) return undefined
      if (ch === '"') quote = undefined
      continue
    }
    if (shell === 'bash' && ch === '\\') {
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '(' || ch === ')' || (shell === 'bash' && ch === '`')) return undefined
    if (ch === '$' && command[i + 1] === '(') return undefined
    if (ch === '|' && command[i + 1] === '|') return undefined
    if (ch === '|' || ch === '<' || ch === '>') {
      hasPipeOrRedirect = true
      continue
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        rawSegments.push({ slice: command.slice(start, i), separator: '&&', hasPipeOrRedirect })
        i++
        start = i + 1
        hasPipeOrRedirect = false
        continue
      }
      const before = command.slice(start, i).trim()
      if (shell === 'pwsh' && before === '') continue
      if (command[i - 1] === '>' || command[i + 1] === '>') {
        hasPipeOrRedirect = true
        continue
      }
      return undefined
    }
    if (ch === ';') {
      rawSegments.push({ slice: command.slice(start, i), separator: ';', hasPipeOrRedirect })
      start = i + 1
      hasPipeOrRedirect = false
      continue
    }
    if (ch === '\r' && command[i + 1] === '\n') {
      rawSegments.push({ slice: command.slice(start, i), separator: '\r\n', hasPipeOrRedirect })
      i++
      start = i + 1
      hasPipeOrRedirect = false
      continue
    }
    if (ch === '\n') {
      rawSegments.push({ slice: command.slice(start, i), separator: '\n', hasPipeOrRedirect })
      start = i + 1
      hasPipeOrRedirect = false
    }
  }
  if (quote !== undefined) return undefined
  rawSegments.push({ slice: command.slice(start), separator: '', hasPipeOrRedirect })
  if (rawSegments.length < 2) return undefined

  let currentCwd = initialCwd
  const result: CompoundShellSegment[] = []
  for (const item of rawSegments) {
    const leadMatch = /^[ \t]*/u.exec(item.slice)
    const leading = leadMatch?.[0] ?? ''
    const rest = item.slice.slice(leading.length)
    const trailMatch = /[ \t]*$/u.exec(rest)
    const trailing = trailMatch?.[0] ?? ''
    const body = rest.slice(0, rest.length - trailing.length)
    result.push({
      leading,
      body,
      trailing,
      separator: item.separator,
      hasPipeOrRedirect: item.hasPipeOrRedirect,
      cwd: currentCwd,
      existingCwd: nearestExistingDir(currentCwd),
    })
    if (body !== '' && !item.hasPipeOrRedirect) {
      currentCwd = advanceCwd(currentCwd, body, shell)
    }
  }
  return result
}

/**
 * Reassemble compound shell segments into a single command string.
 * @param segments - Segments with possibly updated `body` strings.
 * @returns Reassembled shell command preserving original whitespace and separators.
 */
export function joinCompoundShellSegments(
  segments: readonly Pick<CompoundShellSegment, 'leading' | 'body' | 'trailing' | 'separator'>[],
): string {
  return segments.map(seg => seg.leading + seg.body + seg.trailing + seg.separator).join('')
}
