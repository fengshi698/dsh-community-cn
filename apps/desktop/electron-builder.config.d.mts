import type { AfterPackContext, BeforePackContext } from 'app-builder-lib'

type DesktopRuntimeFileFilter = readonly ['**/*'] | readonly ['**/*', '!**/.DS_Store']

/** Electron-builder fields asserted by the Desktop release tests. */
export interface DesktopElectronBuilderConfig {
  readonly appId: string
  readonly productName: string
  readonly buildVersion?: string
  readonly buildNumber?: string
  readonly copyright: string
  readonly artifactName: string
  readonly protocols: readonly [{ readonly name: string; readonly schemes: readonly [string] }]
  readonly directories: {
    readonly output: string
  }
  readonly files: readonly [
    ...string[],
    { readonly from: string, readonly to: 'dsh', readonly filter: DesktopRuntimeFileFilter },
    { readonly from: string, readonly to: 'dsh/node_modules', readonly filter: DesktopRuntimeFileFilter },
  ]
  readonly extraMetadata: {
    readonly dshDesktopAppId: string
    readonly name?: string
    readonly author?: { readonly name: string }
    readonly desktopName?: string
    readonly dshDesktopUpdateChannel?: string
    readonly dshCommunityUpdates?: true
    readonly dshMandatoryUpdatePolicy?: unknown
  }
  readonly asarUnpack: readonly string[]
  readonly extraResources: readonly { readonly from: string, readonly to: 'runtime' | 'icon.png' | 'tray.ico' | `notices/${string}` }[]
  readonly mac: {
    readonly icon: string
    readonly extendInfo: {
      readonly CFBundleLocalizations: readonly string[]
      readonly NSMicrophoneUsageDescription: string
    }
    readonly entitlements: string
    readonly entitlementsInherit: string
    readonly identity: string | undefined
    readonly forceCodeSigning: boolean
    readonly notarize: boolean
    readonly signIgnore: readonly string[]
  }
  readonly dmg: {
    readonly format: 'ULMO'
    readonly sign: boolean
    readonly writeUpdateInfo: boolean
  }
  readonly win: {
    readonly icon: string
    readonly forceCodeSigning: boolean
    readonly signtoolOptions: {
      readonly publisherName: string | undefined
      readonly sign: ((configuration: { path: string, hash: string, isNest: boolean }) => Promise<void>) | undefined
      readonly signingHashAlgorithms: readonly string[]
    }
  }
  readonly nsis: {
    readonly uninstallDisplayName: '${productName}'
    readonly include: string
    readonly oneClick: false
    readonly perMachine: false
    readonly allowElevation: false
    readonly allowToChangeInstallationDirectory: false
    readonly differentialPackage: boolean
    readonly installerSidebar: string
    readonly installerLanguages: readonly string[]
  }
  readonly beforeBuild: () => Promise<boolean>
  readonly beforePack: (context: BeforePackContext) => Promise<void>
  readonly afterPack: (context: AfterPackContext) => Promise<void>
  readonly afterSign: (context: AfterPackContext) => Promise<void>
  readonly artifactBuildCompleted: (artifact: { readonly file: string }) => Promise<void> | undefined
  readonly publish: readonly [{ readonly provider: 'generic', readonly url: string }] | null
}

/**
 * Create electron-builder configuration from one release environment.
 * @param env - Packaging environment.
 * @param hostPlatform - Build-host platform used when no explicit target is present.
 * @param hostArch - Build-host architecture used when no explicit target is present.
 * @param preparedRuntime - Optional isolated dsh runtime directory; omitted uses target-owned resources.
 * @returns electron-builder configuration.
 */
export function createElectronBuilderConfig(
  env?: NodeJS.ProcessEnv,
  hostPlatform?: NodeJS.Platform,
  hostArch?: string,
  preparedRuntime?: string,
): DesktopElectronBuilderConfig

declare const electronBuilderConfig: DesktopElectronBuilderConfig

export default electronBuilderConfig
