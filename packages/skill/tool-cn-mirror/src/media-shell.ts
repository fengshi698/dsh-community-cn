/** Locate literal media commands and discovery operands in flat shell lists. */
import type { ToolId } from './types.ts'

type MediaId = Extract<ToolId, 'ffmpeg' | 'ffprobe'>

interface Reference {
  id: MediaId
  start: number
  end: number
  lookup: boolean
}

const media = /^(ffmpeg|ffprobe)(?:\.exe)?$/iu
const bashHead = /^[ \t]*(?:(?:if|elif|then|else|do|while|until)[ \t]+)?(?:![ \t]+)?/u
const bashProbe = /^(?:which|type|command[ \t]+-[vV])[ \t]+/u
const pwshProbe = /^(?:Get-Command|gcm|where\.exe)[ \t]+/iu

function collect(line: string, offset: number, pwsh: boolean, refs: Reference[]): void {
  const text = line.replace(pwsh ? /^[ \t]+/u : bashHead, '')
  const probe = (pwsh ? pwshProbe : bashProbe).exec(text)
  const args = probe ? text.slice(probe[0].length) : pwsh ? text : text.replace(/^command[ \t]+/u, '')
  const start = offset + line.length - args.length
  for (const word of args.matchAll(pwsh && probe ? /[^ \t,\r]+/gu : /[^ \t\r]+/gu)) {
    const name = word[0]
    if (!/^[-a-z0-9_.]+$/iu.test(name)) break
    const id = media.exec(name)?.[1]?.toLowerCase()
    if (id === 'ffmpeg' || id === 'ffprobe') {
      const pos = start + word.index
      refs.push({ id, start: pos, end: pos + name.length, lookup: !!probe })
    }
    if (!probe) break
  }
}

/**
 * Find bare media commands and lookup operands in a flat command list.
 * Only the command head remains eligible after the first unsupported script construct.
 * @param command - Authorized shell input.
 * @param shell - Local shell dialect.
 * @returns Non-overlapping offsets into the original command in source order.
 */
export function mediaReferences(command: string, shell: string): Reference[] {
  if (!/\bff(?:mpeg|probe)\b/iu.test(command)) return []
  const pwsh = shell === 'pwsh'
  const refs: Reference[] = []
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
    collect(command.slice(start, i), start, pwsh, refs)
    if (c === '&' || (c === '|' && command[i + 1] === '|')) i++
    start = i + 1
  }
  collect(command.slice(start), start, pwsh, refs)
  return refs
}
