/** Build identities and private state for the community Desktop channels. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** Community release channel, independent of the upstream updater channel. */
export type CommunityChannel = 'preview' | 'stable'

/** Values shared by Desktop startup, packaging, and OS registration. */
export interface CommunityIdentity {
  readonly appId: string
  readonly channel: CommunityChannel
  readonly scheme: string
  readonly productName: string
}

const stable = { appId: 'org.dshcommunity.desktop', channel: 'stable', scheme: 'dsh-community', productName: 'DSH Community' } as const
/** Application identifier reserved for local community previews. */
export const COMMUNITY_PREVIEW_APP_ID = 'org.dshcommunity.desktop.preview'

const preview = {
  appId: COMMUNITY_PREVIEW_APP_ID, channel: 'preview', scheme: 'dsh-community-preview', productName: 'DSH Community Preview',
} as const

/** Packaging selects the channel before assigning an application ID. */
export const communityChannels: Readonly<Record<CommunityChannel, CommunityIdentity>> = { preview, stable }

/** Select a community identity from the build's application ID. */
export function communityIdentity(appId: unknown): CommunityIdentity | undefined {
  if (appId === stable.appId) return stable
  if (appId === preview.appId) return preview
  return undefined
}

/** Resolve independent Electron and Harness storage roots for one channel. */
export function communityPaths(appData: string, channel: CommunityChannel): { userData: string; home: string } {
  const root = join(appData, 'DSHCommunity', channel)
  return { userData: join(root, 'electron'), home: join(root, 'home') }
}

/** Discard inherited Host home and deployment overrides, including alternate casing on Windows. */
export function communityEnv(parent: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(parent).filter(([name]) => !['DSH_HOME', 'DEEPSEEK_BASE_URL'].includes(name.toUpperCase())))
  return { ...inherited, DSH_HOME: home }
}

/** Select Electron state before startup reads its locale or acquires the instance lock. */
export function initializeCommunityDesktop(app: Pick<Electron.App, 'getPath' | 'setPath' | 'setAppUserModelId'>, identity: CommunityIdentity): ReturnType<typeof communityPaths> {
  const paths = communityPaths(app.getPath('appData'), identity.channel)
  mkdirSync(paths.userData, { recursive: true })
  app.setPath('userData', paths.userData)
  app.setPath('sessionData', paths.userData)
  if (process.platform === 'win32') app.setAppUserModelId(identity.appId)
  return paths
}
