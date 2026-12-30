/** Read and explicitly refresh observations of actual public file routes. */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { PublicFileRecord, PublicMirrorTemplate } from './catalog.ts'
import { publicDownload } from './github-download.ts'
import type { createTransport } from './transport.ts'

type HostTransport = ReturnType<typeof createTransport>
type Observation = ReturnType<HostTransport['diagnostics']>[number]

/** Redacted diagnostics for one route and capability. */
interface PublicObservation extends Omit<Observation, 'category'> {
  kind: PublicFileRecord['kind'] | 'git-read'
  route: 'direct' | 'mirror'
  category: Observation['category'] | 'unknown'
}

/**
 * Read existing observations by file kind and exact route without issuing requests.
 * @param transport - Transport owning recent file checks.
 * @param records - Host-verified public records to include.
 * @param templates - Release-signed routing rules selected by the Host.
 * @returns Redacted rows. Git reads stay unknown until independently checked by Git.
 */
export function publicDiagnostics(
  transport: HostTransport, records: Iterable<PublicFileRecord>, templates: readonly PublicMirrorTemplate[],
): PublicObservation[] {
  const rows: PublicObservation[] = []
  for (const record of records) {
    const item = publicDownload(record, templates)
    for (const source of item.sources) {
      const route = source.url === record.url ? 'direct' : 'mirror'
      for (const observation of transport.diagnostics({ ...item, sources: [source] })) {
        rows.push({ ...observation, kind: record.kind, route })
      }
    }
  }
  rows.push({
    kind: 'git-read', route: 'direct', host: 'github.com', category: 'unknown', elapsedMs: null, verification: 'not-checked',
  })
  return rows
}

/**
 * Refresh observations of one pinned file using each actual candidate URL, including the official route.
 * @param transport - Host transport owning the download and observed outcomes.
 * @param record - Host-approved public file lock.
 * @param templates - Release-signed route rules selected by the Host.
 * @param signal - Cancellation for all routes.
 * @returns After observations are settled. A total timeout fails the refresh instead of reporting older observations.
 */
export async function refreshPublic(
  transport: HostTransport, record: PublicFileRecord, templates: readonly PublicMirrorTemplate[], signal: AbortSignal,
): Promise<void> {
  const item = publicDownload(record, templates)
  for (const source of item.sources) {
    signal.throwIfAborted()
    try {
      await transport.fetchVerified({ ...item, sources: [source] }, signal, () => undefined, { refresh: true })
    } catch (cause) {
      signal.throwIfAborted()
      if (!(cause instanceof HarnessError) || cause.code !== 'MANAGED_DOWNLOAD_UNAVAILABLE') throw cause
    }
  }
}
