/** Recent transport observations owned by one Host mirror transport. */

/** Remote failures that can affect mirror order. */
export type MirrorFailure = 'connect-timeout' | 'idle-timeout' | 'network' | 'tls'
  | 'rate-limited' | 'status' | 'redirect' | 'response' | 'integrity'

interface Observation {
  readonly at: number
  readonly elapsed: number
  readonly result: 'success' | MirrorFailure
}

/** Orders sources by recent verified success rate and transfer time. */
export class MirrorHealth {
  private readonly observations = new Map<string, Observation[]>()

  constructor(private readonly windowMs: number) {}

  /**
   * Rank candidate keys without changing their order when no observations distinguish them.
   * @param choices - Candidates carrying opaque capability and source keys.
   * @returns Candidates ordered by recent success rate and mean successful duration.
   */
  rank<T extends { readonly healthKey: string }>(choices: readonly T[]): T[] {
    this.expire()
    const scores = choices.map((choice) => {
      const samples = this.observations.get(choice.healthKey)
      if (!samples) return { choice, successRate: 0.5, meanMs: Infinity }
      const successes = samples.filter(sample => sample.result === 'success')
      return {
        choice,
        successRate: successes.length / samples.length,
        meanMs: successes.reduce((sum, sample) => sum + sample.elapsed, 0) / (successes.length || 1),
      }
    })
    scores.sort((left, right) => right.successRate - left.successRate || left.meanMs - right.meanMs)
    return scores.map(score => score.choice)
  }

  /**
   * Record a completed request without recording its URL or diagnostic text.
   * @param key - Opaque capability and source key.
   * @param result - Verified success or remote failure category.
   * @param elapsed - Request duration in milliseconds.
   */
  record(key: string, result: Observation['result'], elapsed: number): void {
    this.expire()
    const sample = { at: performance.now(), result, elapsed }
    const samples = this.observations.get(key)
    if (samples) samples.push(sample)
    else this.observations.set(key, [sample])
  }

  /**
   * Read the most recent observation still in the health window.
   * @param key - Opaque capability and source key.
   * @returns The latest transfer result and duration, when observed.
   */
  latest(key: string): Observation | undefined {
    this.expire()
    return this.observations.get(key)?.at(-1)
  }

  private expire(): void {
    const oldest = performance.now() - this.windowMs
    for (const [key, samples] of this.observations) {
      const recent = samples.filter(sample => sample.at >= oldest)
      if (recent.length) this.observations.set(key, recent)
      else this.observations.delete(key)
    }
  }
}
