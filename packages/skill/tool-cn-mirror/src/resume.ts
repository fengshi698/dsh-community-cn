/** Keep one interrupted, untrusted prefix per digest. No request URL, token or header survives the operation. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { missing, sameFile } from './store.ts'

const fingerprintBytes = 32
const trailerBytes = 2 * fingerprintBytes

function fingerprint(...values: string[]): Buffer {
  return createHash('sha256').update(JSON.stringify(values)).digest()
}

/** Identity of the current partial response. Only a fresh response can supply a Range validator. */
export interface Checkpoint {
  readonly source: string
  readonly validator: Buffer
  readonly bytes: number
}

/**
 * Match the exact redirect destination and strong entity tag without retaining either value.
 * @param url - Final source URL.
 * @param etag - Strong ETag supplied by the origin.
 * @returns Fixed-length validator fingerprint.
 */
export function validator(url: string, etag: string): Buffer {
  return fingerprint(url, etag)
}

/**
 * Claim a saved prefix for a single writer, or open a new private stage. Saved bytes never qualify as a cache hit.
 * @param path - Unique staging name within the download cache.
 * @param saved - Optional checkpoint path for this digest.
 * @param size - Expected complete byte count.
 * @param sources - Currently permitted source URLs.
 * @returns An open staging handle and a resumable candidate when its source is still approved.
 */
export async function openStage(path: string, saved: string | undefined, size: number, sources: string[]): Promise<{
  file: FileHandle
  checkpoint?: Checkpoint
}> {
  if (saved) {
    const claimed = await rename(saved, path).then(() => true, (cause: unknown) => {
      if (!missing(cause)) throw cause
      return false
    })
    if (claimed) {
      const stat = await lstat(path, { bigint: true })
      const bytes = Number(stat.size) - trailerBytes
      if (stat.isFile() && stat.nlink === 1n && bytes > 0 && bytes < size) {
        const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW)
        let keep = false
        try {
          const trailer = Buffer.alloc(trailerBytes)
          if (sameFile(stat, await file.stat({ bigint: true }))
            && (await file.read(trailer, 0, trailer.length, bytes)).bytesRead === trailer.length) {
            const source = sources.find(url => fingerprint(url).equals(trailer.subarray(0, fingerprintBytes)))
            if (source) {
              await file.truncate(bytes)
              keep = true
              return { file, checkpoint: { source, bytes, validator: trailer.subarray(fingerprintBytes) } }
            }
          }
        } finally {
          if (!keep) await file.close()
        }
      }
      await rm(path, { force: true })
    }
  }
  return { file: await open(path, 'wx+', 0o600) }
}

/**
 * Append the checkpoint to the owned stage before atomically saving it.
 * @param file - Open private stage.
 * @param checkpoint - Interrupted prefix and fingerprints of its source and validator.
 * @returns Whether the file holds the full prefix and trailer.
 */
export async function sealStage(file: FileHandle, checkpoint: Checkpoint): Promise<boolean> {
  const stat = await file.stat()
  if (stat.nlink !== 1 || stat.size !== checkpoint.bytes || !checkpoint.bytes) return false
  const trailer = Buffer.concat([fingerprint(checkpoint.source), checkpoint.validator])
  return (await file.write(trailer, 0, trailer.length, stat.size)).bytesWritten === trailer.length
}
