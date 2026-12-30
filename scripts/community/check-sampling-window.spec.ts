import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'
import { afterEach, expect, it, vi } from 'vitest'
import { checkSamplingWindow } from './check-sampling-window.ts'

const now = new Date('2026-12-28T00:05:00Z')
const env = {
  GITHUB_REPOSITORY: 'example/community',
  GITHUB_RUN_ID: '412',
  GITHUB_RUN_ATTEMPT: '1',
  GH_TOKEN: 'synthetic-test-token',
}

function dispatch(id: number, runNumber: number, createdAt = '2026-12-28T00:01:00Z') {
  return { id, run_number: runNumber, run_attempt: 1, event: 'workflow_dispatch', created_at: createdAt }
}

function history(...runs: Array<ReturnType<typeof dispatch> & { conclusion?: string }>) {
  return Response.json({ total_count: runs.length, workflow_runs: runs })
}

function workflow() {
  const text = readFileSync(new URL('../../.github/workflows/community-mirrors.yml', import.meta.url), 'utf8')
  return load(text) as {
    permissions: Record<string, string>
    on: Record<string, unknown>
    jobs: { sample: { steps: Array<{ id?: string; run?: string; if?: string; env?: Record<string, string> }> } }
  }
}

afterEach(() => vi.unstubAllGlobals())

it('allows the first dispatch with a complete matching UTC day history', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    history(dispatch(413, 8), dispatch(412, 7)),
  )
  vi.stubGlobal('fetch', fetch)
  expect(await checkSamplingWindow(env, now)).toEqual({ state: 'allowed', day: '2026-12-28' })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0]?.[0]).toEqual(
    new URL('https://api.github.com/repos/example/community/actions/workflows/community-mirrors.yml/runs?event=workflow_dispatch&created=2026-12-28&per_page=100'),
  )
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    redirect: 'error',
    credentials: 'omit',
    headers: { authorization: 'Bearer synthetic-test-token' },
  })
})

it('blocks the next same-day trigger before the sampling step can request an artifact', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    history(dispatch(412, 7), { ...dispatch(411, 6), conclusion: 'cancelled' }),
  )
  vi.stubGlobal('fetch', fetch)
  const decision = await checkSamplingWindow(env, now)
  expect(decision).toEqual({ state: 'already-dispatched' })
  const job = workflow()
  expect(job.on).toEqual({ workflow_dispatch: null })
  expect(job.permissions).toEqual({ actions: 'read', contents: 'read' })
  const { steps } = job.jobs.sample
  const gate = steps.findIndex(step => step.id === 'window')
  expect(steps[gate]).toMatchObject({
    run: 'node scripts/community/check-sampling-window.ts',
    env: { GH_TOKEN: '${{ github.token }}' },
  })
  const sample = steps[gate + 1]
  expect(sample?.run).toBe('node scripts/community/check-channel.ts --mode range --utc-day "$SAMPLING_DAY"')
  expect(sample?.env).toEqual({ SAMPLING_DAY: '${{ steps.window.outputs.day }}' })
  expect(sample?.if).toBe("${{ steps.window.outputs.day != '' }}")
  const outputs = { day: decision.state === 'allowed' ? decision.day : '' }
  const expression = sample?.if?.slice(3, -2) ?? ''
  expect(runInNewContext(expression, { steps: { window: { outputs } } }, { timeout: 1000 })).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('skips a rerun even if it starts on a later UTC day', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await checkSamplingWindow({ ...env, GITHUB_RUN_ATTEMPT: '2' }, new Date('2026-12-29T00:05:00Z'))).toEqual({
    state: 'rerun',
  })
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['HTTP error', () => new Response(null, { status: 403 })],
  ['invalid JSON', () => new Response('not JSON')],
  ['missing current dispatch', () => history(dispatch(411, 6))],
  ['older UTC dispatch day', () => history(dispatch(412, 7, '2026-12-27T23:59:59Z'))],
  ['invalid timestamp', () => history(dispatch(412, 7, '2026-12-28T25:00:00Z'))],
  ['duplicate dispatch', () => history(dispatch(412, 7), dispatch(412, 7))],
  ['wrong event', () => Response.json({ total_count: 1, workflow_runs: [{ ...dispatch(412, 7), event: 'push' }] })],
  ['incomplete history', () => Response.json({ total_count: 2, workflow_runs: [dispatch(412, 7)] })],
  ['paginated history', () => Response.json({ total_count: 1, workflow_runs: [dispatch(412, 7)] }, {
    headers: { link: '<https://api.github.com/example?page=2>; rel="next"' },
  })],
])('fails closed for %s', async (_name, respond) => {
  vi.stubGlobal('fetch', vi.fn(respond))
  expect(await checkSamplingWindow(env, now)).toEqual({ state: 'history-unavailable' })
})

it('fails closed on a transport error', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError('test transport error')))
  expect(await checkSamplingWindow(env, now)).toEqual({ state: 'history-unavailable' })
})

it.each([['first', '412'], ['second', '413']])('only the first dispatch sets the workflow step output (%s)', (_name, runId) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sampling-window-'))
  const output = join(dir, 'output')
  const script = fileURLToPath(new URL('./check-sampling-window.ts', import.meta.url))
  const fetchFixture = `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async (url) => {
      const day = url.searchParams.get('created')
      const prior = { id: 412, run_number: 7, run_attempt: 1, event: 'workflow_dispatch', created_at: day + 'T00:00:00Z' }
      const next = { ...prior, id: 413, run_number: 8 }
      return Response.json({ total_count: 2, workflow_runs: [next, prior] })
    }
  `)}`
  try {
    writeFileSync(output, '')
    const result = spawnSync(process.execPath, ['--import', fetchFixture, script], {
      env: { ...process.env, ...env, GITHUB_RUN_ID: runId, GITHUB_OUTPUT: output },
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    const stepOutput = readFileSync(output, 'utf8')
    if (runId === '412') {
      expect(stepOutput).toMatch(/^day=\d{4}-\d{2}-\d{2}\n$/)
    } else {
      expect(stepOutput).toBe('')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
