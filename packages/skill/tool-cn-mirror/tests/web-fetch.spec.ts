/** Zero-intrusion CommunityHttpFetchProvider overlay tests for GitHub Raw, Blob, API, and repository/tree synthesis. */
import type { PublicGithubRoute } from '@deepseek-ai/dsh-app-boot'
import { HttpFetchProvider, LOCAL_FETCH_PROVIDER_ID } from '@deepseek-ai/dsh-web-fetch-http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommunityHttpFetchProvider } from '../src/web-fetch.ts'

describe('CommunityHttpFetchProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function makeRoute(prefix = 'https://gh-proxy.com/'): {
    route: PublicGithubRoute
    recorded: { candidate: string; ok: boolean }[]
  } {
    const recorded: { candidate: string; ok: boolean }[] = []
    const route: PublicGithubRoute = {
      urls(url: string): readonly string[] {
        if (url.startsWith('https://raw.githubusercontent.com/') || url.startsWith('https://api.github.com/repos/')) {
          return [prefix + url, 'https://gh-proxy.org/' + url, url]
        }
        return [url]
      },
      record(candidate: string, ok: boolean): void {
        recorded.push({ candidate, ok })
      },
      async gitEnvironment() {
        return {}
      },
    }
    return { route, recorded }
  }

  it('registers under the built-in http provider ID and delegates non-GitHub URLs directly', async () => {
    const spy = vi.spyOn(HttpFetchProvider.prototype, 'fetch').mockResolvedValue({
      statusCode: 200,
      url: 'https://example.com/docs',
      body: { kind: 'text', content: 'hello' },
      truncated: false,
    })
    const { route } = makeRoute()
    const provider = new CommunityHttpFetchProvider(() => route)
    expect(provider.id).toBe(LOCAL_FETCH_PROVIDER_ID)
    expect(provider.available()).toBe(true)

    const result = await provider.fetch({ url: 'https://example.com/docs' })
    expect(result.statusCode).toBe(200)
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0]?.[0]).toEqual({ url: 'https://example.com/docs' })
  })

  it('normalizes GitHub blob URLs to raw.githubusercontent.com and fails over across mirrors on 429/5xx', async () => {
    const rawTarget = 'https://raw.githubusercontent.com/xbtlin/ai-berkshire/main/SKILL.md'
    const spy = vi.spyOn(HttpFetchProvider.prototype, 'fetch').mockImplementation(async (req) => {
      if (req.url === 'https://gh-proxy.com/' + rawTarget) {
        return {
          statusCode: 429,
          url: req.url,
          body: { kind: 'text', content: 'rate limited' },
          truncated: false,
        }
      }
      if (req.url === 'https://gh-proxy.org/' + rawTarget) {
        return {
          statusCode: 200,
          url: req.url,
          body: { kind: 'text', content: '# AI Berkshire Skill' },
          truncated: false,
        }
      }
      throw new Error(`unexpected URL ${req.url}`)
    })

    const { route, recorded } = makeRoute()
    const provider = new CommunityHttpFetchProvider(() => route)
    const res = await provider.fetch({ url: 'https://github.com/xbtlin/ai-berkshire/blob/main/SKILL.md' })

    expect(res.statusCode).toBe(200)
    expect(res.url).toBe(rawTarget)
    expect(res.body).toEqual({ kind: 'text', content: '# AI Berkshire Skill' })
    expect(spy).toHaveBeenCalledTimes(2)
    expect(recorded).toEqual([
      { candidate: 'https://gh-proxy.com/' + rawTarget, ok: false },
      { candidate: 'https://gh-proxy.org/' + rawTarget, ok: true },
    ])
  })

  it('synthesizes repository tree Markdown and SKILL.md/README.md content through mirrors when github.com HTML is requested', async () => {
    vi.spyOn(HttpFetchProvider.prototype, 'fetch').mockImplementation(async (req) => {
      if (req.url.endsWith('https://api.github.com/repos/xbtlin/ai-berkshire')) {
        return {
          statusCode: 200,
          url: req.url,
          body: {
            kind: 'text',
            content: JSON.stringify({ default_branch: 'main', description: 'Value investing skill' }),
          },
          truncated: false,
        }
      }
      if (req.url.endsWith('https://api.github.com/repos/xbtlin/ai-berkshire/contents?ref=main')) {
        return {
          statusCode: 200,
          url: req.url,
          body: {
            kind: 'text',
            content: JSON.stringify([
              { name: 'SKILL.md', path: 'SKILL.md', type: 'file' },
              { name: 'scripts', path: 'scripts', type: 'dir' },
            ]),
          },
          truncated: false,
        }
      }
      if (req.url === 'https://gh-proxy.com/https://raw.githubusercontent.com/xbtlin/ai-berkshire/main/SKILL.md') {
        return {
          statusCode: 404,
          url: req.url,
          body: { kind: 'text', content: 'stale edge' },
          truncated: false,
        }
      }
      if (req.url === 'https://gh-proxy.org/https://raw.githubusercontent.com/xbtlin/ai-berkshire/main/SKILL.md') {
        return {
          statusCode: 200,
          url: req.url,
          body: { kind: 'text', content: 'Install via npx skills add.' },
          truncated: false,
        }
      }
      throw new Error(`unexpected URL ${req.url}`)
    })

    const { route } = makeRoute()
    const provider = new CommunityHttpFetchProvider(() => route)
    const res = await provider.fetch({ url: 'https://github.com/xbtlin/ai-berkshire' })

    expect(res.statusCode).toBe(200)
    expect(res.url).toBe('https://github.com/xbtlin/ai-berkshire')
    expect(res.body.content).toContain('# xbtlin/ai-berkshire (main)')
    expect(res.body.content).toContain('Value investing skill')
    expect(res.body.content).toContain('- scripts/')
    expect(res.body.content).toContain('Install via npx skills add.')
  })
})
