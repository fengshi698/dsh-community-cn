/** Locate literal media and Git commands and discovery operands in flat shell lists. */
import type { ToolId } from './types.ts'

type MediaId = Extract<ToolId, 'ffmpeg' | 'ffprobe'>

/** One bare tool token or lookup operand inside a flat shell command list. */
export interface ToolReference<Id extends ToolId = ToolId> {
  readonly id: Id
  readonly start: number
  readonly end: number
  readonly segmentEnd: number
  readonly lookup: boolean
}

const media = /^(ffmpeg|ffprobe)(?:\.exe)?$/iu
const anyTool = /^(ffmpeg|ffprobe|git)(?:\.exe)?$/iu
const bashHead = /^[ \t]*(?:(?:if|elif|then|else|do|while|until)[ \t]+)?(?:![ \t]+)?/u
const bashProbe = /^(?:which|type|command[ \t]+-[vV])[ \t]+/u
const pwshProbe = /^(?:Get-Command|gcm|where\.exe)[ \t]+/iu

function collect<Id extends ToolId>(
  line: string,
  offset: number,
  pwsh: boolean,
  pattern: RegExp,
  isAllowed: (value: string) => value is Id,
  refs: ToolReference<Id>[],
): void {
  const text = line.replace(pwsh ? /^[ \t]+/u : bashHead, '')
  const probe = (pwsh ? pwshProbe : bashProbe).exec(text)
  let args = text
  if (probe) {
    args = text.slice(probe[0].length)
  } else if (!pwsh) {
    args = text.replace(/^command[ \t]+/u, '')
  }
  const start = offset + line.length - args.length
  const segmentEnd = offset + line.length
  for (const word of args.matchAll(pwsh && probe ? /[^ \t,\r]+/gu : /[^ \t\r]+/gu)) {
    const name = word[0]
    if (!/^[-a-z0-9_.]+$/iu.test(name)) break
    const matched = pattern.exec(name)?.[1]?.toLowerCase()
    if (matched !== undefined && isAllowed(matched)) {
      const pos = start + word.index
      refs.push({ id: matched, start: pos, end: pos + name.length, segmentEnd, lookup: !!probe })
    }
    if (!probe) break
  }
}

function scanReferences<Id extends ToolId>(
  command: string,
  shell: string,
  quickTest: RegExp,
  pattern: RegExp,
  isAllowed: (value: string) => value is Id,
): ToolReference<Id>[] {
  if (!quickTest.test(command)) return []
  const pwsh = shell === 'pwsh'
  const refs: ToolReference<Id>[] = []
  const escape = pwsh ? '`' : '\\'
  let start = 0
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i)
    if (quote === "'") {
      if (c === quote) quote = ''
      continue
    }
    if (c === escape) {
      if (command[++i] === '\n') break
      continue
    }
    if ((!pwsh && c === '`') || (c === '$' && command[i + 1] === '(')) break
    if (quote) {
      if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") {
      if (command[i - 1] === (pwsh ? '@' : '$')) break
      quote = c
      continue
    }
    if ('#(){}'.includes(c) || command.startsWith('<<', i)) break
    if (c === '&') {
      if (command[i - 1] === '>' || command[i - 1] === '<') continue
      if (command[i + 1] !== '&') break
    } else if (c !== ';' && c !== '|' && c !== '\n') continue
    collect(command.slice(start, i), start, pwsh, pattern, isAllowed, refs)
    if (c === '&' || (c === '|' && command[i + 1] === '|')) i++
    start = i + 1
  }
  collect(command.slice(start), start, pwsh, pattern, isAllowed, refs)
  return refs
}

function isMediaId(value: string): value is MediaId {
  return value === 'ffmpeg' || value === 'ffprobe'
}

function isToolId(value: string): value is ToolId {
  return value === 'ffmpeg' || value === 'ffprobe' || value === 'git'
}

/**
 * Find bare media commands and lookup operands in a flat command list.
 * Only the command head remains eligible after the first unsupported script construct.
 * @param command - Authorized shell input.
 * @param shell - Local shell dialect.
 * @returns Non-overlapping offsets into the original command in source order.
 */
export function mediaReferences(command: string, shell: string): ToolReference<MediaId>[] {
  return scanReferences(command, shell, /\bff(?:mpeg|probe)\b/iu, media, isMediaId)
}

/**
 * Find bare managed tool commands (`ffmpeg`, `ffprobe`, `git`) and lookup operands in a flat command list.
 * @param command - Authorized shell input.
 * @param shell - Local shell dialect.
 * @returns Non-overlapping offsets and segment bounds in source order.
 */
export function shellToolReferences(command: string, shell: string): ToolReference[] {
  return scanReferences(command, shell, /\b(?:ff(?:mpeg|probe)|git)\b/iu, anyTool, isToolId)
}
