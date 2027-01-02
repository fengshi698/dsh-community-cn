/** Offline metadata signing. The release operator supplies a private key in memory. */
import { createHash, createPublicKey, sign, type KeyObject } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { Envelope } from '@deepseek-ai/dsh-tool-cn-mirror'
import { inspectRelease } from './release-check.ts'
import { communityIdentity } from '../../apps/desktop/src/community.ts'
import { communityArtifactURL, communitySources, type Release } from '../../apps/desktop/src/community-update.ts'

/**
 * Bind both updater and community hashes to the same final artifact.
 * @param file - Signed macOS ZIP or Windows installer.
 * @param metadata - Reviewed community identity, target, version and public artifact URL.
 * @param expiresAt - Expiry in milliseconds since the Unix epoch.
 * @param keyId - Identifier of the release public key embedded in Desktop.
 * @param privateKey - Offline release signing key, independent of the tool catalog key.
 * @returns Base64 envelope for the configured community feed.
 */
export async function signRelease(
  file: string, metadata: Omit<Release, 'bytes' | 'sha256'>, expiresAt: number, keyId: string, privateKey: KeyObject,
): Promise<Envelope> {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 signing key')
  const { appId, channel, target, version, url } = metadata
  const identity = communityIdentity(appId)
  const source = communitySources.get(appId + '/' + target)
  if (!identity || identity.channel !== channel || !source || source.keyId !== keyId
    || !source.publicKey.equals(createPublicKey(privateKey))
    || !communityArtifactURL(url, target, source.feed, source.allowedOrigins)
    || !file.endsWith(target === 'darwin-arm64' ? '.zip' : '.exe')) {
    throw new Error('Unknown community update source, target or signing key')
  }
  const inspected = await inspectRelease(file)
  if (inspected.trust !== 'verified' || inspected.appId !== appId || inspected.version !== version || inspected.target !== target) {
    throw new Error('Community artifact did not pass release inspection')
  }
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  let bytes = 0
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    bytes += chunk.length
    sha256.update(chunk)
    sha512.update(chunk)
  }
  if (bytes !== inspected.bytes || sha256.digest('hex') !== inspected.sha256) throw new Error('Community artifact changed after inspection')
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error('Invalid community release expiry')
  const release = { appId, channel, target, version, url, bytes, sha256: inspected.sha256 }
  const payload = Buffer.from(JSON.stringify({ format: 'dsh-community-release-v1', expiresAt, sha512: sha512.digest('base64'), release }))
  return { keyId, payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }
}
