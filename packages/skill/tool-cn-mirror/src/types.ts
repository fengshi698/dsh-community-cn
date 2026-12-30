/** Catalog, download, and preparation data shared by the community Desktop tool runtime. */

/** Supported operating system and CPU pairs. */
export type Target = 'win32-x64' | 'darwin-arm64'

/** Tool identifiers and their built-in executable checks. */
export type ToolId = 'ffmpeg' | 'ffprobe' | 'git'

/** Download URL and exact HTTPS hostnames permitted for redirect hops. */
export interface Source {
  /** Exact HTTPS artifact URL. */
  url: string
  /** Hostnames the transfer may follow from this URL. */
  redirects: string[]
}

/** Locked archive and executable selection for one tool on one target. */
export interface Asset {
  id: ToolId
  target: Target
  version: string
  bytes: number
  sha256: string
  sources: Source[]
  entry: string
  requires: string[]
  license: string
  check: ToolId
}

/** Signed UTF-8 JSON catalog payload and Ed25519 signature, both encoded as Base64. */
export interface Envelope {
  /** Base64-encoded bytes of the UTF-8 JSON record that was signed. */
  payload: string
  /** Base64-encoded Ed25519 signature over the decoded payload. */
  signature: string
  /** Identifier for a public key bundled with this build. */
  keyId: string
}

/** Catalog revision and its compatible tool assets. */
export interface Catalog {
  revision: number
  assets: Asset[]
}

/** Tool executable after a successful capability check. */
export interface Ready {
  id: ToolId
  exe: string
  version: string
  origin: 'managed' | 'system'
}

/** Progress of an on-demand tool operation. */
export interface Progress {
  phase: 'fetch' | 'verify' | 'prepare' | 'ready' | 'failed'
  bytes: number
  total: number
  host: string
}

/** Public npm tarball metadata recorded by the Host from the official release. */
export interface NpmFile {
  /** Unscoped name from the public npm registry. */
  readonly name: string
  /** Exact published version. */
  readonly version: string
  /** Exact tarball size in bytes. */
  readonly bytes: number
  /** SHA-256 of the official tarball for the shared download cache. */
  readonly sha256: string
  /** Canonical SHA-512 SRI from official npm release metadata. */
  readonly integrity: string
  /** Allow the equivalent public npmmirror route before npm. */
  readonly mirror?: boolean
}

/** A workspace pnpm lock and the complete set of independent public pins it selects. */
export interface NodeLock {
  readonly file: string
  readonly packages: readonly NpmFile[]
}
