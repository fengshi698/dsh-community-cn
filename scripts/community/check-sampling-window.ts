/** Read workflow history to admit at most one first attempt per UTC dispatch day. */
import { appendFile } from 'node:fs/promises'

type SamplingDecision =
  | { state: 'allowed'; day: string }
  | { state: 'already-dispatched' | 'rerun' | 'history-unavailable' }

interface Dispatch {
  id: number
  run_number: number
  run_attempt: number
  created_at: string
}

const maxRuns = 100
const positiveIntegerText = /^[1-9]\d*$/
const repositoryName = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isDispatch(value: unknown): value is Dispatch {
  return typeof value === 'object' && value !== null
    && 'id' in value && isPositiveInteger(value.id)
    && 'run_number' in value && isPositiveInteger(value.run_number)
    && 'run_attempt' in value && isPositiveInteger(value.run_attempt)
    && 'event' in value && value.event === 'workflow_dispatch'
    && 'created_at' in value && typeof value.created_at === 'string'
    && utcTimestamp.test(value.created_at) && Number.isFinite(Date.parse(value.created_at))
}

function readDispatches(input: unknown, day: string): Dispatch[] | undefined {
  if (typeof input !== 'object' || input === null
    || !('total_count' in input) || !('workflow_runs' in input)
    || !Array.isArray(input.workflow_runs)
    || input.workflow_runs.length > maxRuns || input.total_count !== input.workflow_runs.length
    || !input.workflow_runs.every(isDispatch)) return
  const runs = input.workflow_runs
  if (runs.some(run => !run.created_at.startsWith(day))
    || new Set(runs.map(run => run.id)).size !== runs.length
    || new Set(runs.map(run => run.run_number)).size !== runs.length) return
  return runs
}

/**
 * Decide whether the current attempt is eligible to sample on its UTC dispatch day.
 * @param env - GitHub Actions run identifiers and read-only Actions token.
 * @param now - Time used to choose the UTC dispatch day.
 * @returns The authorized day, a deliberate skip, or a failure to establish eligibility.
 */
export async function checkSamplingWindow(env: NodeJS.ProcessEnv, now: Date): Promise<SamplingDecision> {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GH_TOKEN: token } = env
  if (!attempt || !positiveIntegerText.test(attempt)) return { state: 'history-unavailable' }
  if (attempt !== '1') return { state: 'rerun' }
  if (!repo || !repositoryName.test(repo) || !runId || !positiveIntegerText.test(runId) || !token) {
    return { state: 'history-unavailable' }
  }

  const day = now.toISOString().slice(0, 10)
  const route = new URL(`https://api.github.com/repos/${repo}/actions/workflows/community-mirrors.yml/runs`)
  route.searchParams.set('event', 'workflow_dispatch')
  route.searchParams.set('created', day)
  route.searchParams.set('per_page', String(maxRuns))
  try {
    const response = await fetch(route, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2026-03-10',
      },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status !== 200 || response.headers.get('link')?.includes('rel="next"')) {
      await response.body?.cancel()
      return { state: 'history-unavailable' }
    }
    const runs = readDispatches(await response.json(), day)
    const current = runs?.find(run => String(run.id) === runId)
    if (!runs || !current) return { state: 'history-unavailable' }
    if (current.run_attempt !== 1) return { state: 'rerun' }
    if (runs.some(run => run.run_number < current.run_number)) return { state: 'already-dispatched' }
    return { state: 'allowed', day }
  } catch {
    // Keep request details and the Actions token out of error output.
    return { state: 'history-unavailable' }
  }
}

async function main(): Promise<number> {
  const decision = await checkSamplingWindow(process.env, new Date())
  switch (decision.state) {
    case 'allowed': {
      const output = process.env.GITHUB_OUTPUT
      if (!output) {
        console.error('GitHub Actions step output path is missing')
        return 1
      }
      await appendFile(output, `day=${decision.day}\n`)
      return 0
    }
    case 'already-dispatched':
      console.log('An earlier dispatch used this UTC sampling day')
      return 0
    case 'rerun':
      console.log('Workflow reruns skip channel sampling')
      return 0
    case 'history-unavailable':
      console.error('Could not verify workflow dispatch history for the current UTC day')
      return 1
  }
}

if (import.meta.main) process.exitCode = await main()
