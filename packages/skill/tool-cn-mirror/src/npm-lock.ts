/** Match a single-project pnpm lock to independent Host pins and generate an offline local-tarball lock. */

import { NPMMIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY, registryPlan } from '@deepseek-ai/dsh-plugin-manager/registry'
import { HarnessError } from '@deepseek-ai/dsh-error'
import Schema from '@deepseek-ai/schemastery'
import { satisfies, valid, validRange } from 'semver'
import { parseDocument, stringify } from 'yaml'
import { z } from 'zod'
import type { NodeLock, NpmFile, Source } from './types.ts'

/** Loader input for additional public npm tarball pins. */
export const npmFileConfig: Schema<NpmFile> = Schema.object({
  name: Schema.string().required(),
  version: Schema.string().required(),
  bytes: Schema.natural().min(1).max(Number.MAX_SAFE_INTEGER).required(),
  sha256: Schema.string().required(),
  integrity: Schema.string().required(),
  mirror: Schema.boolean().default(false),
})

const publicPins: readonly NpmFile[] = [
  {
    name: 'is-number', version: '7.0.0', bytes: 3730, mirror: true,
    sha256: '7b75c1057198cf97696909a9bee176c9c5e9bcb5b03bf3ecef2f484defadd51e',
    integrity: 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==',
  },
  {
    name: 'papaparse', version: '5.5.3', bytes: 46635, mirror: true,
    sha256: '70d82c907d1881b3cc55caac4c0fe2f3e5e6f71cb77b417f085b41093e7f3f91',
    integrity: 'sha512-5QvjGxYVjxO59MGU2lHVYpRWBBtKHnlIAcSe1uNFCkkptUh63NFRj0FJQm7nR67puEruUci/ZkjmEFrjCAyP4A==',
  },
]

const npmName = z.string().max(128).regex(/^[a-z0-9][a-z0-9._-]*[a-z0-9]$|^[a-z0-9]$/u)
  .refine(name => !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/u.test(name))
const exactVersion = z.string().max(80).refine(version => valid(version) === version)
const semverRange = z.string().min(1).max(128).refine(range => validRange(range) !== null)
const validSRI = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/u

/** Check and freeze additional public npm pins before admitting tool calls.
 * @param additional Pins curated from official release metadata and tarballs.
 * @returns Pins indexed by exact npm package identity.
 */
export function selectNpmFiles(additional: readonly NpmFile[]): ReadonlyMap<string, NpmFile> {
  const pins = new Map<string, NpmFile>()
  for (const file of [...publicPins, ...additional]) {
    const identity = file.name + '@' + file.version
    if (pins.has(identity) || !npmName.safeParse(file.name).success || !exactVersion.safeParse(file.version).success
      || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || !/^[a-f0-9]{64}$/u.test(file.sha256)
      || !validSRI.test(file.integrity)) throw new HarnessError('Invalid public npm tarball pin in Host configuration.', 'CN_NODE_CATALOG_INVALID')
    pins.set(identity, { ...file })
  }
  return pins
}

/** Derive exact anonymous npm and approved npmmirror URLs from a checked pin.
 * @param file An independently selected public tarball pin.
 * @returns Registry coordinates and permitted redirect hosts, in registry plan order.
 */
export function npmSources(file: NpmFile): Source[] {
  const plan = registryPlan(file.mirror === true ? NPMMIRROR_REGISTRY : OFFICIAL_NPM_REGISTRY, {
    registry: OFFICIAL_NPM_REGISTRY,
    resolved: OFFICIAL_NPM_REGISTRY,
    fallbackRegistries: file.mirror === true ? [NPMMIRROR_REGISTRY] : [],
  })
  const path = file.name + '/-/' + file.name + '-' + file.version + '.tgz'
  return plan.map(registry => ({
    url: (registry ?? OFFICIAL_NPM_REGISTRY) + path,
    redirects: registry === NPMMIRROR_REGISTRY ? ['cdn.npmmirror.com'] : [],
  }))
}

const sections = ['dependencies', 'devDependencies'] as const
const dependencySpecs = z.record(npmName, semverRange)
const installScripts = new Set([
  'preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare', 'prepublish', 'prepublishonly',
  'dependencies', 'pnpm:devpreinstall',
])
const scripts = z.record(z.string(), z.string()).refine(values =>
  Object.keys(values).every(name => !installScripts.has(name.toLowerCase())),
)
const manifest = z.strictObject({
  private: z.boolean().optional(), name: z.string().max(214).optional(), version: exactVersion.optional(),
  description: z.string().optional(), license: z.string().optional(), type: z.enum(['module', 'commonjs']).optional(),
  main: z.string().optional(), module: z.string().optional(), types: z.string().optional(),
  exports: z.unknown().optional(), imports: z.unknown().optional(), files: z.array(z.string()).optional(),
  engines: z.strictObject({ node: semverRange.optional(), pnpm: semverRange.optional() }).optional(),
  packageManager: z.string().regex(/^pnpm@\d+\.\d+\.\d+$/u).optional(),
  scripts: scripts.optional(),
  dependencies: dependencySpecs.optional(),
  devDependencies: dependencySpecs.optional(),
})
const lockedDeps = z.record(npmName, z.strictObject({ specifier: semverRange, version: exactVersion }))
const lock = z.strictObject({
  lockfileVersion: z.literal('9.0'),
  settings: z.strictObject({
    autoInstallPeers: z.literal(true),
    excludeLinksFromLockfile: z.literal(false),
  }),
  importers: z.strictObject({ '.': z.strictObject({
    dependencies: lockedDeps.optional(), devDependencies: lockedDeps.optional(),
  }) }),
  packages: z.record(z.string(), z.strictObject({
    resolution: z.strictObject({ integrity: z.string().regex(validSRI) }),
    engines: z.object({ node: semverRange.optional() }).strict().optional(),
  })),
  snapshots: z.record(z.string(), z.strictObject({ dependencies: z.record(npmName, exactVersion).optional() })),
})

/** Return a lock refusal without exposing workspace lock contents.
 * @returns A typed error for malformed or unsupported pnpm input.
 */
export function invalidNodeLock(): HarnessError {
  return new HarnessError(
    'Use one pnpm v9 lock for an unscoped public package tree with SHA-512 integrity. '
    + 'Custom resolutions, workspace links, builds, and alternate managers are unsupported.',
    'CN_NODE_LOCK_INVALID',
  )
}

function json(text: string): unknown {
  try { return JSON.parse(text) } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause
    throw invalidNodeLock()
  }
}

function yaml(text: string): unknown {
  const parsed = parseDocument(text, { schema: 'core', strict: true })
  if (parsed.errors.length || parsed.warnings.length) throw invalidNodeLock()
  try { return parsed.toJS({ maxAliasCount: 0 }) } catch (cause) {
    if (!(cause instanceof ReferenceError)) throw cause
    throw invalidNodeLock()
  }
}

/** Parse a bounded pnpm lock and manifest and match their full graph to trusted public pins.
 * @param file Workspace path of the approved pnpm lock.
 * @param lockText UTF-8 pnpm-lock.yaml.
 * @param manifestText UTF-8 package.json.
 * @param pins Exact public release pins selected by the Host.
 * @returns Verified public node lock, dependency edges, and pnpm inputs derived from the lock.
 */
export function planNodeLock(file: string, lockText: string, manifestText: string, pins: ReadonlyMap<string, NpmFile>) {
  const requested = manifest.safeParse(json(manifestText))
  const parsed = lock.safeParse(yaml(lockText))
  if (!requested.success || !parsed.success) throw invalidNodeLock()
  const model = parsed.data
  const importer = model.importers['.']
  const roots = new Set<string>()
  for (const section of sections) {
    const specs = Object.entries(requested.data[section] ?? {})
    const deps = importer[section] ?? {}
    if (Object.keys(deps).length !== specs.length) throw invalidNodeLock()
    for (const [name, range] of specs) {
      const resolved = deps[name]
      if (resolved?.specifier !== range || !satisfies(resolved.version, range)) throw invalidNodeLock()
      roots.add(name + '@' + resolved.version)
    }
  }
  const keys = Object.keys(model.packages)
  if (!roots.size || !keys.length || keys.length > 64 || keys.length !== Object.keys(model.snapshots).length) throw invalidNodeLock()
  const packages = keys.map((identity) => {
    const pin = pins.get(identity)
    if (!pin || pin.integrity !== model.packages[identity]?.resolution.integrity || !Object.hasOwn(model.snapshots, identity)) {
      throw new HarnessError('Every npm lock entry needs a matching Host-pinned public tarball.', 'CN_NODE_PACKAGE_UNPINNED')
    }
    return pin
  })
  if (new Set(packages.map(pin => pin.name)).size !== packages.length) throw invalidNodeLock()
  const edges = new Map(packages.map((pin) => {
    const identity = pin.name + '@' + pin.version
    return [identity, model.snapshots[identity]?.dependencies ?? {}] as const
  }))
  const reachable = new Set<string>()
  while (roots.size) {
    const target = roots.values().next().value
    if (target === undefined) break
    roots.delete(target)
    const deps = edges.get(target)
    if (!deps) throw invalidNodeLock()
    reachable.add(target)
    for (const [name, version] of Object.entries(deps)) {
      const identity = name + '@' + version
      if (!reachable.has(identity)) roots.add(identity)
    }
  }
  if (reachable.size !== packages.length) throw invalidNodeLock()
  const projectLock: NodeLock = { file, packages }
  const local = (name: string) => 'file:../tarballs/' + name + '.tgz'
  const localKey = (name: string) => name + '@' + local(name)
  const localImporter = Object.fromEntries(sections.map(section => [
    section, Object.fromEntries(Object.keys(importer[section] ?? {}).map(name => [name, { specifier: local(name), version: local(name) }])),
  ]))
  return {
    lock: projectLock, edges,
    engines: requested.data.engines, pnpmVersion: requested.data.packageManager?.slice('pnpm@'.length),
    localManifest: JSON.stringify({
      private: true,
      ...Object.fromEntries(sections.map(section => [
        section, Object.fromEntries(Object.keys(importer[section] ?? {}).map(name => [name, local(name)])),
      ])),
    }),
    localLock: stringify({
      lockfileVersion: model.lockfileVersion,
      settings: model.settings,
      importers: { '.': localImporter },
      packages: Object.fromEntries(packages.map(pin => [localKey(pin.name), {
        version: pin.version, resolution: { integrity: pin.integrity, tarball: local(pin.name) },
      }])),
      snapshots: Object.fromEntries(packages.map(pin => [localKey(pin.name), {
        dependencies: Object.fromEntries(Object.keys(edges.get(pin.name + '@' + pin.version) ?? {}).map(name => [name, local(name)])),
      }])),
    }),
  }
}

/** Verify that authenticated npm package metadata describes the exact locked dependency edges.
 * @param text The package.json from the pinned tarball.
 * @param file The independently checked public pin.
 * @param dependencies Exact transitive versions from the lock snapshot.
 * @param nodeVersion Active bundled Node.js version (without a leading v).
 */
export function checkPackageManifest(text: string, file: NpmFile, dependencies: Record<string, string>, nodeVersion: string): void {
  const parsed = z.looseObject({
    name: z.literal(file.name), version: z.literal(file.version), dependencies: dependencySpecs.optional(),
    scripts: scripts.optional(),
    engines: z.object({ node: semverRange.optional() }).optional(),
  }).safeParse(json(text))
  if (!parsed.success) throw invalidNodeLock()
  const data = parsed.data
  if (['bin', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'gypfile', 'os', 'cpu', 'libc', 'pnpm', 'workspaces']
    .some(key => Object.hasOwn(data, key))) throw invalidNodeLock()
  if (data.engines?.node && !satisfies(nodeVersion, data.engines.node)) throw invalidNodeLock()
  const expected = Object.entries(data.dependencies ?? {})
  if (expected.length !== Object.keys(dependencies).length
    || expected.some(([name, range]) => !Object.hasOwn(dependencies, name) || !satisfies(dependencies[name] ?? '', range))) throw invalidNodeLock()
}
