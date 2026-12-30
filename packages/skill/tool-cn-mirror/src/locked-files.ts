/** Parse fixed, hashed Python requirements and match them to independently pinned public wheels. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import Schema from '@deepseek-ai/schemastery'
import type { Source } from './types.ts'

/** Complete file pin from trusted Host records or independent PyPI release metadata. */
export interface LockedFile {
  /** PyPI distribution name. */
  name: string
  /** Exact version from the official PyPI wheel record. */
  version: string
  /** Exact wheel filename, including compatibility tags. */
  filename: string
  /** Complete wheel size in bytes from the PyPI file record. */
  bytes: number
  /** Lowercase hexadecimal SHA-256 of the complete wheel. */
  sha256: string
  /** Official PyPI file route and any equivalent approved mirror routes. */
  sources: Source[]
}

/** Loader input for additional public PyPI wheel records. */
export const lockedFileConfig: Schema<LockedFile> = Schema.object({
  name: Schema.string().required(), version: Schema.string().required(), filename: Schema.string().required(),
  bytes: Schema.natural().min(1).max(Number.MAX_SAFE_INTEGER).required(), sha256: Schema.string().required(),
  sources: Schema.array(Schema.object({ url: Schema.string().required(), redirects: Schema.array(Schema.string()).required() })).required(),
})

const namePattern = '[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?'
const groups = new RegExp(`^(${namePattern})(\\[${namePattern}(?: *, *${namePattern})*\\])? *(.*)$`, 'iu')
const versionPattern = '(?:[0-9]+!)?[0-9][a-z0-9._+-]*'
const exactVersion = new RegExp(`^== *(${versionPattern})$`, 'iu')
const constraint = new RegExp(`^(?:===|==|!=|~=|>=|<=|>|<) *${versionPattern}(?:\\*)?$`, 'iu')
const digest = /^[a-f0-9]{64}$/u
const filename = /^[a-z0-9_.+!-]+\.whl$/iu
const officialHost = 'files.pythonhosted.org'
const mirrorPrefixes = new Map([
  ['pypi.tuna.tsinghua.edu.cn', ''], ['mirrors.aliyun.com', '/pypi'], ['mirrors.ustc.edu.cn', '/pypi'],
])

function key(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, '-')
}

/**
 * Report malformed Python requirements without echoing private lock contents.
 * @returns A typed failure for unsupported requirements syntax.
 */
export function invalidLock(): HarnessError {
  return new HarnessError('Use a UTF-8 requirements file with exact package versions and SHA-256 wheel hashes. URLs, local packages and pip options are unsupported.', 'CN_PYTHON_LOCK_INVALID')
}

function parseSpecifier(spec: string) {
  if (/[\u0000-\u001f\u007f]/u.test(spec)) throw invalidLock()
  const separator = spec.indexOf(';')
  const main = separator < 0 ? spec : spec.slice(0, separator)
  const marker = separator < 0 ? undefined : spec.slice(separator + 1).trim()
  const match = groups.exec(main.trim())
  if (!match?.[1] || (marker !== undefined && (!marker || !/^[a-z0-9_.'"=!><~() ,+/-]+$/iu.test(marker)))) throw invalidLock()
  const [, name, extras, constraints] = match
  if (constraints && !constraints.split(',').every(part => constraint.test(part.trim()))) throw invalidLock()
  return { name: key(name), extras: extras ?? '', constraints: constraints ?? '', marker }
}

/**
 * Validate each Python specifier as one argument, retaining commas and environment markers.
 * @param specs - Individual PEP 508 package specifiers without URLs or pip options.
 * @returns The input specifiers as distinct arguments.
 */
export function packageArgs(specs: readonly string[]): string[] {
  return specs.map((spec) => {
    parseSpecifier(spec)
    return spec
  })
}

function wheel(
  name: string, version: string, tags: string, bytes: number, sha256: string, path: string,
): LockedFile {
  const file = `${name}-${version}-${tags}.whl`
  const remotePath = '/packages/' + path + '/' + file
  return {
    name, version, filename: file, bytes, sha256,
    sources: [...mirrorPrefixes, [officialHost, ''] as const].map(([host, prefix]) => ({
      url: 'https://' + host + prefix + remotePath, redirects: [],
    })),
  }
}

// Exact PyPI release JSON digests and sizes, compared with the listed mirrors.
const builtinWheels = [
  wheel('idna', '3.10', 'py3-none-any', 70442, '946d195a0d259cbba61165e88e65941f16e9b36ea6ddb97f00452bae8b1287d3',
    '76/c6/c88e154df9c4e1a2a66ccf0005a88dfb2650c1dffb6f5ce603dfbd452ce3'),
  wheel('xlrd', '2.0.2', 'py2.py3-none-any', 96555, 'ea762c3d29f4cca48d82df517b6d89fbce4db3107f9d78713e48cd321d5c9aa9',
    '1a/62/c8d562e7766786ba6587d09c5a8ba9f718ed3fa8af7f4553e8f91c36f302'),
]

function safeSourcePath(pin: LockedFile): string | undefined {
  const official = pin.sources.find(source => URL.parse(source.url)?.hostname === officialHost)
  const path = official && URL.parse(official.url)?.pathname
  if (!path || !/^\/packages\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{60}\//u.test(path)
    || path.split('/').at(-1) !== pin.filename) return undefined
  return path
}

/**
 * Validate exact public wheel pins before a Host starts accepting Python requests.
 * @param additional - Additional records curated by the Host operator.
 * @returns Independent wheel records keyed by normalized name and exact version.
 */
export function selectLockedFiles(additional: readonly LockedFile[]): ReadonlyMap<string, readonly LockedFile[]> {
  const locks = new Map<string, LockedFile[]>()
  const names = new Set<string>()
  for (const pin of [...builtinWheels, ...additional]) {
    const normalized = key(pin.name)
    const path = safeSourcePath(pin)
    if (!new RegExp(`^${namePattern}$`, 'iu').test(pin.name) || !exactVersion.test('==' + pin.version)
      || !filename.test(pin.filename) || !pin.filename.startsWith(`${normalized.replaceAll('-', '_')}-${pin.version}-`)
      || !digest.test(pin.sha256) || !Number.isSafeInteger(pin.bytes) || pin.bytes <= 0 || !path
      || names.has(pin.filename) || new Set(pin.sources.map(source => source.url)).size !== pin.sources.length
      || pin.sources.some(({ url, redirects }) => {
        const parsed = URL.parse(url)
        const host = parsed?.hostname ?? ''
        const prefix = host === officialHost ? '' : mirrorPrefixes.get(host)
        return prefix === undefined || redirects.length > 0 || url !== 'https://' + host + prefix + path
      })) {
      throw new HarnessError('Invalid public Python wheel pin in Host configuration.', 'CN_PYTHON_CATALOG_INVALID')
    }
    names.add(pin.filename)
    const identity = `${normalized}==${pin.version.toLowerCase()}`
    const entries = locks.get(identity) ?? []
    entries.push(structuredClone(pin))
    locks.set(identity, entries)
  }
  return locks
}

/** One exact requirement with the Host pins matching its hashes. */
export interface LockedRequirement {
  readonly identity: string
  readonly requirement: string
  readonly files: readonly LockedFile[]
}

/**
 * Parse a pip requirements lock with SHA-256 hashes and preserve environment markers.
 * @param text - Bounded UTF-8 workspace lock contents.
 * @param catalog - Host wheel pins from a separate trust source.
 * @returns Fixed requirements with only matching Host wheel candidates.
 */
export function lockedRequirements(text: string, catalog: ReadonlyMap<string, readonly LockedFile[]>): LockedRequirement[] {
  const lines = text.replace(/\\\r?\n[ \t]*/gu, ' ').split(/\r?\n/u)
    .map(line => line.replace(/(^|[ \t])#.*$/u, '').trim()).filter(Boolean)
  if (!lines.length || lines.length > 64) throw invalidLock()
  const requirements = []
  for (const line of lines) {
    const [spec, ...hashArgs] = line.split(/[ \t]+--hash=/u)
    if (!spec) throw invalidLock()
    const { name, extras, constraints, marker } = parseSpecifier(spec)
    const version = exactVersion.exec(constraints)?.[1]
    if (!version || !hashArgs.length || hashArgs.some(hash => !/^sha256:[a-f0-9]{64}$/u.test(hash))) throw invalidLock()
    const hashes = new Set(hashArgs.map(hash => hash.slice(7)))
    const identity = `${name}==${version.toLowerCase()}`
    const files = catalog.get(identity)?.filter(pin => hashes.has(pin.sha256))
    if (!files?.length) throw new HarnessError(
      'No matching Host-pinned public wheel was found. Use a lock with independently recorded public wheels for every requirement.',
      'CN_PYTHON_WHEEL_UNPINNED',
    )
    requirements.push({ identity, requirement: `${name}${extras}==${version}` + (marker ? ` ; ${marker}` : ''), files })
  }
  return requirements
}
