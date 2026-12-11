type MiliSeconds = number;

export interface RateLimiterQuota {
  /** How often are `max_tokens` fully replenished. */
  quotaTimeMs: MiliSeconds;
  /** Token limit. This translates on how large can an instantaneous batch of tokens be. */
  quota: number;
}

/**
 * Generic Cell Rate Algorithm is a leaky bucket-type scheduling algorithm.
 *
 * Most rate-limit implementations are either time-bucket or leaky-bucket based. The time-bucket requires the storage
 * of two values and does not enforce a rate, while the leaky-bucket approach requires a separate process to
 * continually refill the bucket. GCRA only storing a value (the TAT) while still being simple. GCRA may be rarely
 * used because of its perceived complexity.
 *
 * GCRA aims to limit requests to `R = L/P`, where this implementation sets `L = 1` for simplicity. The target rate
 * then is `R = 1/P` so request separated by at least `P` are not limited. Define the Theoretical Arrival Time (TAT)
 * of the next request to be equal
 */
export class RateLimiterGRCA<Key> {
  /** Time when the bucket will be full for each peer. TAT (theoretical arrival time) from GCRA */
  private readonly tatPerKey = new Map<Key, MiliSeconds>();
  private readonly startTimeMs = Date.now();

  constructor(
    /** After how long is the bucket considered full via replenishing 1T every `t`. */
    private readonly msPerBucket: MiliSeconds,
    /** How often is 1 token replenished */
    private readonly msPerToken: MiliSeconds
  ) {}

  static fromQuota<Key>(quota: RateLimiterQuota): RateLimiterGRCA<Key> {
    if (quota.quota === 0) {
      throw Error("Max number of tokens should be positive");
    }
    const msPerBucket = quota.quotaTimeMs;
    if (msPerBucket === 0) {
      throw Error("Replenish time must be positive");
    }
    const msPerToken = msPerBucket / quota.quota;
    return new RateLimiterGRCA(msPerBucket, msPerToken);
  }

  allows(key: Key, tokens: number): boolean {
    if (this.msUntilAllowed(key, tokens) > 0) {
      return false;
    }
    this.consume(key, tokens);
    return true;
  }

  /**
   * Time until `tokens` are available for `key`, 0 if they are available now. Does not charge the tokens.
   * Returns Infinity if `tokens` is more than a full bucket, which can never be served.
   */
  msUntilAllowed(key: Key, tokens: number): MiliSeconds {
    const additionalTime = this.msToReplenish(tokens);

    if (additionalTime > this.msPerBucket) {
      // the time required to process this amount of tokens is longer than the time that makes the bucket full.
      return Infinity;
    }

    const msSinceStart = Date.now() - this.startTimeMs;
    // If the key is new, we consider their bucket full (which means, their request will be allowed)
    const resetTimeForKey = this.tatPerKey.get(key) ?? msSinceStart;

    // check how soon could the request be made
    const earliestTime = resetTimeForKey + additionalTime - this.msPerBucket;
    return Math.max(0, earliestTime - msSinceStart);
  }

  /**
   * Charge `tokens` to `key`. The caller must not use them before `msUntilAllowed()` has elapsed: charging ahead of
   * time queues the request behind the ones already charged.
   */
  consume(key: Key, tokens: number): void {
    const msSinceStart = Date.now() - this.startTimeMs;
    const resetTimeForKey = this.tatPerKey.get(key) ?? msSinceStart;

    // calculate the new TAT
    this.tatPerKey.set(key, Math.max(msSinceStart, resetTimeForKey) + this.msToReplenish(tokens));
  }

  /** Removes keys for which their bucket is full by `time_limit` */
  pruneByTime(timeLimit: MiliSeconds): void {
    for (const entry of this.tatPerKey.entries()) {
      // remove those for which tat < lim
      if (entry[1] < timeLimit) {
        this.tatPerKey.delete(entry[0]);
      }
    }
  }

  pruneByKey(key: Key): void {
    this.tatPerKey.delete(key);
  }

  /** how long does it take to replenish these tokens */
  private msToReplenish(tokens: number): MiliSeconds {
    // Defense in depth: a non-positive count must still be charged, not skipped.
    return this.msPerToken * Math.max(1, tokens);
  }
}
