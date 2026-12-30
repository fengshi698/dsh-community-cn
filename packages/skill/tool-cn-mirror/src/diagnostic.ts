/** Model-visible download diagnostics from pinned sources and verified transport observations. */
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { PublicCatalog, PublicFileRecord } from './catalog.ts'
import { pinnedPublicFile } from './github-download.ts'
import { classifyFailure, doctorName, isOfficialHost } from './policy.ts'
import { publicDiagnostics, refreshPublic } from './probe.ts'
import type { createTransport } from './transport.ts'
import type { Catalog } from './types.ts'

/**
 * Reduce an error tail to a fixed category and an exact recognized public hostname.
 * @param text - Log output that can contain credentials, private hosts, and local paths.
 * @returns A diagnostic summary without underlying log text, paths, or URLs.
 */
export function redact(text: string): string {
  const category = classifyFailure(text)
  for (const match of text.matchAll(/https:\/\/[^\s'"<>]+/gu)) {
    const hostname = URL.parse(match[0])?.hostname
    if (hostname && isOfficialHost(hostname)) return category + ' (' + hostname + ')'
  }
  return category
}

/**
 * Define the tool that reads cached source observations and explicitly refreshes a pinned public file.
 * @param catalog - Verified tool inventory for this Host.
 * @param transport - Downloader owned by the same Desktop Host.
 * @param github - Exact public file records approved by this Host.
 * @param check - Confirm Session approval for an explicit refresh.
 * @returns The local diagnostics tool. Reading observations performs no probes.
 */
export function doctorTool(
  catalog: Catalog, transport: ReturnType<typeof createTransport>, github: PublicCatalog, check: (exec: ToolRunContext) => void,
) {
  const fields = {
    category: { type: 'string', required: true },
    host: { type: 'string', required: true },
    elapsedMs: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
    verification: { type: 'string', enum: ['not-checked', 'verified', 'mismatch'], required: true },
  } as const
  return defineTool({
    name: doctorName,
    description: 'Read recent managed download outcomes. Cached reads are offline. Set refresh to an exact Host-pinned public GitHub file URL only when the user asks to recheck its sources. File checks do not establish Git availability.',
    parameters: {
      refresh: { type: 'string', description: 'Exact Host-pinned public GitHub file URL to recheck with approval.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          sources: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false,
              properties: fields,
            },
          },
          github: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false,
              properties: {
                ...fields,
                kind: { type: 'string', enum: ['raw', 'release', 'snapshot', 'git-read'], required: true },
                route: { type: 'string', enum: ['direct', 'mirror'], required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      let records: Iterable<PublicFileRecord> = github.files.values()
      if (args.refresh !== undefined) {
        check(exec)
        const file = pinnedPublicFile(github, args.refresh)
        await refreshPublic(transport, file, github.templates, exec.signal)
        records = [file]
      }
      return {
        sources: catalog.assets.flatMap(asset => transport.diagnostics({
          key: asset.sha256, sources: asset.sources, scope: { target: asset.target, tool: asset.id, resource: 'archive' },
        })),
        github: publicDiagnostics(transport, records, github.templates),
      }
    },
  })
}
