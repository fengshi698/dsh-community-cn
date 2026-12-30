/** Public, version-specific approvals for distributing community binaries. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { prerelease, valid } from 'semver'
import { communitySources, CommunityUpdates } from '../src/community-update.ts'
import type { CommunityIdentity } from '../src/community.ts'

const root = resolve(import.meta.dirname, '../../..')

/** These license texts accompany every new community build, including local previews. */
export const communityNotices = ['LICENSE', 'packages/skill/tool-cn-mirror/LICENSE.cn-mirror', 'THIRD_PARTY_NOTICES.md']
  .map(file => ({ from: join(root, file), to: 'notices/' + basename(file) }))

interface DistributionReview {
  readonly productName: string
  readonly signingIdentity?: string
  readonly files: Readonly<Record<string, string>>
}

/** Reviewed icon and redistribution records, indexed by identity, target and version. */
export const distributionReviews: ReadonlyMap<string, DistributionReview> = new Map()

/**
 * @param identity - Fixed channel chosen by the packaging command or found in the application.
 * @param target - Native update target.
 * @param version - Exact release version.
 * @returns Pinned publisher, updater cache, artwork and redistribution materials. Missing approval stops signing.
 */
export function communityRelease(identity: CommunityIdentity, target: string, version: string) {
  const key = identity.appId + '/' + target
  const source = communitySources.get(key)
  if (!source?.publisher || !new CommunityUpdates(identity, target, source).enabled) throw new Error('Community release trust is missing')
  if (valid(version) !== version || (identity.channel === 'stable' && prerelease(version))) throw new Error('Invalid community release version')
  const review = distributionReviews.get(key + '/' + version)
  if (review?.productName !== identity.productName || (target === 'darwin-arm64' && !review.signingIdentity)) {
    throw new Error('Missing community product or distribution approval')
  }
  const assets = join(root, 'apps/desktop/resources/community', identity.channel, target)
  const files = target === 'darwin-arm64' ? ['icon-macos.png'] : [
    'tray-windows.ico', 'brand.png', 'brand-2x.png', 'brand-dark.png', 'brand-dark-2x.png', 'uninstaller-sidebar.png',
  ]
  const notices = [...communityNotices, { from: join(assets, 'BINARY-NOTICES.md'), to: 'notices/BINARY-NOTICES.md' }]
  for (const path of [...notices.map(item => item.from), ...[...files, 'icon-windows.png'].map(file => join(assets, file))]) {
    const bytes = readFileSync(path)
    if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== review.files[basename(path)]) {
      throw new Error('Unapproved community release file: ' + basename(path))
    }
  }
  return {
    assets, notices, publisher: source.publisher, signingIdentity: review.signingIdentity,
    update: { provider: 'generic', url: source.feed, updaterCacheDirName: identity.scheme + '-updater' },
  }
}
