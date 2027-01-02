/**
 * Fast, curl-free, SHA-256-verified mirror installer for standalone connector CLI binaries (such as `@larksuite/cli`).
 * Tries `registry.npmmirror.com/-/binary/lark-cli/...` first, then ranked `PublicGithubRoute` release mirrors,
 * verifying the archive against the package's bundled `checksums.txt` before extracting `lark-cli`.
 */

import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { extract } from 'tar'
import { openPromise } from 'yauzl'

const MAX_BINARY_ARCHIVE_BYTES = 64 * 1024 * 1024
const PER_SOURCE_TIMEOUT_MS = 20_000
const NPMMIRROR_LARK_BASE = 'https://registry.npmmirror.com/-/binary/lark-cli'

const PLATFORM_MAP: Readonly<Record<string, string>> = {
  darwin: 'darwin',
  linux: 'linux',
  win32: 'windows',
}

const ARCH_MAP: Readonly<Record<string, string>> = {
  x64: 'amd64',
  arm64: 'arm64',
  riscv64: 'riscv64',
}

function parseExpectedSha256(checksumsText: string, archiveName: string): string | undefined {
  for (const line of checksumsText.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const sep = trimmed.indexOf('  ')
    if (sep <= 0) continue
    const digest = trimmed.slice(0, sep).toLowerCase()
    const name = trimmed.slice(sep + 2).trim()
    if (name === archiveName && /^[0-9a-f]{64}$/u.test(digest)) return digest
  }
  return undefined
}

async function fetchAndVerifyArchive(
  url: string,
  archivePath: string,
  expectedSha256: string,
  signal: AbortSignal,
): Promise<number> {
  const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(PER_SOURCE_TIMEOUT_MS)])
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    credentials: 'omit',
    signal: attemptSignal,
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`HTTP ${response.status} from ${url}`)
  }
  const hash = createHash('sha256')
  let totalBytes = 0
  const out = createWriteStream(archivePath)
  const reader = response.body.getReader()
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      totalBytes += chunk.value.length
      if (totalBytes > MAX_BINARY_ARCHIVE_BYTES) {
        throw new Error(`Archive from ${url} exceeded ${MAX_BINARY_ARCHIVE_BYTES} bytes`)
      }
      hash.update(chunk.value)
      if (!out.write(chunk.value)) {
        await new Promise<void>((resolve, reject) => {
          out.once('drain', resolve)
          out.once('error', reject)
        })
      }
    }
  } finally {
    out.end()
    await new Promise<void>((resolve) => { out.once('close', resolve) })
    await reader.cancel().catch(() => undefined)
  }
  const actual = hash.digest('hex')
  if (actual !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${basename(archivePath)}: expected ${expectedSha256}, got ${actual}`)
  }
  return totalBytes
}

async function extractBinaryFromZip(archivePath: string, binaryName: string, outputPath: string, signal: AbortSignal): Promise<void> {
  const zip = await openPromise(archivePath, { lazyEntries: true, autoClose: false, decodeStrings: true })
  try {
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted()
      const normalized = entry.fileName.replaceAll('\\', '/')
      if (normalized === binaryName || normalized.endsWith('/' + binaryName)) {
        const readStream = await zip.openReadStreamPromise(entry)
        await pipeline(readStream, createWriteStream(outputPath), { signal })
        return
      }
    }
    throw new Error(`${binaryName} not found in ${archivePath}`)
  } finally {
    zip.close()
  }
}

async function extractBinaryFromTarGz(archivePath: string, binaryName: string, extractDir: string): Promise<string> {
  await extract({
    file: archivePath,
    cwd: extractDir,
    strict: true,
    filter: (entryPath) => {
      const clean = entryPath.replace(/^\.\//u, '')
      return clean === binaryName
    },
  })
  return join(extractDir, binaryName)
}

/**
 * Create the Host binary mirror installer used by connectors such as Feishu (`lark-cli`).
 * @param publicGithub - Optional public GitHub mirror route provider for release fallback and health tracking.
 * @param platform - Target OS platform.
 * @param arch - Target CPU architecture.
 * @returns Callback resolving `true` when the requested binary was downloaded, verified, and installed.
 */
export function createLocalBinaryInstaller(
  publicGithub?: () => PublicGithubRoute | undefined,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): (executable: string, signal: AbortSignal) => Promise<boolean> {
  return async (executable: string, signal: AbortSignal): Promise<boolean> => {
    const binaryName = basename(executable)
    if (binaryName !== 'lark-cli' && binaryName !== 'lark-cli.exe') return false
    const binDir = dirname(executable)
    const pkgRoot = dirname(binDir)
    const platformName = PLATFORM_MAP[platform]
    const archName = ARCH_MAP[arch]
    if (!platformName || !archName) return false

    const rawPkg = await readFile(join(pkgRoot, 'package.json'), 'utf8').catch(() => undefined)
    const rawChecksums = await readFile(join(pkgRoot, 'checksums.txt'), 'utf8').catch(() => undefined)
    if (!rawPkg || !rawChecksums) return false
    let version: string | undefined
    try {
      const parsed = JSON.parse(rawPkg) as { name?: unknown; version?: unknown }
      if (parsed.name !== '@larksuite/cli' || typeof parsed.version !== 'string' || !parsed.version) return false
      version = parsed.version
    } catch (_invalidManifest) {
      return false
    }

    const isWin = platformName === 'windows'
    const ext = isWin ? '.zip' : '.tar.gz'
    const archiveName = `lark-cli-${version}-${platformName}-${archName}${ext}`
    const expectedSha256 = parseExpectedSha256(rawChecksums, archiveName)
    if (!expectedSha256) return false

    const npmmirrorUrl = `${NPMMIRROR_LARK_BASE}/v${version}/${archiveName}`
    const githubUrl = `https://github.com/larksuite/cli/releases/download/v${version}/${archiveName}`
    const route = publicGithub?.()
    const githubCandidates = route ? route.urls(githubUrl) : [githubUrl]
    const sources = [npmmirrorUrl, ...githubCandidates]

    const workDir = await mkdtemp(join(tmpdir(), 'dsh-lark-cli-'))
    try {
      const archivePath = join(workDir, archiveName)
      let downloaded = false
      for (const sourceUrl of sources) {
        signal.throwIfAborted()
        const started = performance.now()
        try {
          const bytes = await fetchAndVerifyArchive(sourceUrl, archivePath, expectedSha256, signal)
          if (sourceUrl !== npmmirrorUrl) route?.record(sourceUrl, true, performance.now() - started, bytes)
          downloaded = true
          break
        } catch (_sourceError) {
          signal.throwIfAborted()
          if (sourceUrl !== npmmirrorUrl) route?.record(sourceUrl, false, performance.now() - started)
        }
      }
      if (!downloaded) return false

      const stagedBin = join(workDir, 'staged-' + binaryName)
      if (isWin) {
        await extractBinaryFromZip(archivePath, binaryName, stagedBin, signal)
      } else {
        const extracted = await extractBinaryFromTarGz(archivePath, binaryName, workDir)
        await copyFile(extracted, stagedBin)
      }
      await mkdir(binDir, { recursive: true })
      const tempDest = join(binDir, `.${binaryName}.${process.pid}.${Date.now()}.tmp`)
      await copyFile(stagedBin, tempDest)
      await chmod(tempDest, 0o755)
      await rename(tempDest, executable)
      return true
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
