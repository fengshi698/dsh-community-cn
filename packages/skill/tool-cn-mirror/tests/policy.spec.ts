import { describe, expect, it } from 'vitest'
import { redact } from '../src/diagnostic.ts'
import { classify, missingCommand, shellFailure, suggest, type Observation } from '../src/policy.ts'

const asset = 'https://raw.githubusercontent.com/example/project/ref/archive.zip'
const failure: Observation = {
  tool: 'bash', command: 'curl ' + asset, exit: 28, cancelled: false,
  output: 'curl: (28) Connection timed out', publicUrl: asset,
}

describe('public mirror policy', () => {
  it('requires independent public evidence for an exact official HTTPS destination', () => {
    expect(classify(asset, true)).toBe('public')
    expect(classify(asset, false)).toBe('direct-only')
  })

  it.each([
    'https://github.com.example.test/example/project',
    'https://127.0.0.1/example/project',
    'https://github.com./example/project',
    'https://github.com:443/example/project',
    'https://u:FAKE@github.com/example/project',
    'https://github.com@example.test/example/project',
    'https://%67ithub.com/example/project',
    'https://github.com/example/project?X-Amz-Signature=FAKE',
    'https://github.com/example/project?',
    'https://github.com/example/project#',
    'https://github.com//example/project',
    'https://github.com/a/../example/project',
    'https://github.com/example%2fproject',
    'https://github.com/example%252fproject',
    'https://github.com/example/%FF',
    'https://github.com/example\\project',
    'http://github.com/example/project',
    ' https://github.com/example/project',
  ])('keeps unsafe targets direct-only even with public evidence for %s', (url) => {
    expect(classify(url, true)).toBe('direct-only')
  })

  it.each<Partial<Observation>>([
    { exit: 0 },
    { exit: null },
    { cancelled: true },
    { tool: 'unknown_shell' },
    { output: 'HTTP 401 Unauthorized\nConnection timed out' },
    { output: 'HTTP 403\nConnection timed out' },
    { output: 'fatal: could not read Username\nConnection timed out' },
    { output: 'Permission denied\nConnection timed out' },
    { output: 'already exists\nConnection timed out' },
    { output: 'ENOSPC\nConnection timed out' },
    { output: 'Request cancelled\nConnection timed out' },
    { publicUrl: 'https://raw.githubusercontent.com/example/project/ref/archive.zip?token=FAKE' },
    { publicUrl: 'https://unknown.test/example/project' },
    { command: 'npm run build' },
    { command: 'git push ' + asset },
  ])('does not turn a blocked or unrelated observation into advice (%j)', (change) => {
    expect(suggest({ ...failure, ...change })).toBeUndefined()
  })

  it('does not infer whether a repository is public from shell text', () => {
    const { publicUrl: _claimedUrl, ...unverified } = failure
    expect(suggest(unverified)).toBeUndefined()
  })

  it.each([
    { tool: 'bash', transfer: 'wget', exit: 6 },
    { tool: 'bash', transfer: 'curl', exit: 130 },
    { tool: 'bash', transfer: 'curl', exit: 23 },
    { tool: 'bash', transfer: 'curl', exit: 67 },
    { tool: 'pwsh', transfer: 'wget', exit: 4 },
    { tool: 'pwsh', transfer: 'curl', exit: 28 },
  ])('prioritizes the exact command and exit status over an earlier timed-out request (%j)', ({ tool, transfer, exit }) => {
    expect(suggest({ ...failure, tool, command: transfer + ' ' + asset, exit, output: 'Connection timed out' })).toBeUndefined()
  })

  it.each([
    { tool: 'bash', transfer: 'curl', exit: 28 },
    { tool: 'shell', transfer: 'wget', exit: 4 },
    { tool: 'pwsh', transfer: 'curl.exe', exit: 28 },
    { tool: 'pwsh', transfer: 'wget.exe', exit: 4 },
    { tool: 'pwsh', transfer: 'Invoke-WebRequest', exit: 1 },
    { tool: 'bash', transfer: 'git clone', exit: 128 },
  ])('offers read-only diagnostics for a known public transfer with a compatible exit status (%j)', ({ tool, transfer, exit }) => {
    expect(suggest({ ...failure, tool, command: transfer + ' ' + asset, exit, output: 'Connection timed out' })).toContain('cn_doctor')
  })

  it.each([130, 137, 143, 0xC000013A])('treats exit %s as interrupted in both shell result formats', (exitCode) => {
    const text = 'git: command not found'
    expect(shellFailure({ exitCode, stderr: { text } })).toBeUndefined()
    expect(shellFailure(text + `\n[exit code: ${String(exitCode)}]`)).toBeUndefined()
  })

  it('lets an explicit authentication failure take precedence over command-not-found text', () => {
    expect(missingCommand('Authentication required\ngit: command not found')).toBeUndefined()
  })

  it('reduces an error tail to a category and an approved host', () => {
    const diagnostic = redact([
      'curl: (28) Connection timed out',
      'https://u:FAKE@raw.githubusercontent.com/example/project/ref/archive.zip?token=FAKE#FAKE',
      'Authorization: Bearer FAKE',
      'https://u:FAKE@h.test/x?token=FAKE',
      'C:\\fixture\\FAKE',
    ].join('\n'))
    expect(diagnostic).toBe('network (raw.githubusercontent.com)')
    expect(diagnostic).not.toContain('FAKE')
  })
})
