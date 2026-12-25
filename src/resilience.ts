/**
 * Resilience primitives protecting self-hosted Langfuse instances (ClickHouse /
 * PostgreSQL) from runaway AI agent loops:
 * - TokenBucketRateLimiter: per-client HTTP rate limiting (429 + Retry-After)
 * - CircuitBreaker: fails fast during upstream Langfuse outages
 */

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

/**
 * In-memory token-bucket rate limiter keyed by client IP or auth principal.
 *
 * Memory is bounded: buckets that have refilled completely carry no state
 * worth keeping and are pruned periodically (every `pruneEveryCalls` calls),
 * and the map is hard-capped at `maxBuckets` (oldest-refilled evicted first).
 */
export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly fullRefillMs: number;
  private callsSincePrune = 0;

  constructor(
    requestsPerMinute: number,
    private readonly maxBuckets = 10_000,
    private readonly pruneEveryCalls = 256
  ) {
    this.capacity = Math.max(1, requestsPerMinute);
    this.refillPerMs = this.capacity / 60_000;
    this.fullRefillMs = Math.ceil(this.capacity / this.refillPerMs);
  }

  /** Number of tracked client buckets (for tests and /ready diagnostics). */
  get size(): number {
    return this.buckets.size;
  }

  /**
   * Removes buckets idle long enough to have fully refilled. Returns the
   * number of buckets removed.
   */
  prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.lastRefillMs >= this.fullRefillMs) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Consumes one token for `key` if available, returning retry metadata if denied.
   */
  consume(key: string, nowMs = Date.now()): RateLimitDecision {
    if (++this.callsSincePrune >= this.pruneEveryCalls) {
      this.callsSincePrune = 0;
      this.prune(nowMs);
    }
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxBuckets) {
        this.prune(nowMs);
        // Still full: evict the least recently refilled bucket (Map keeps
        // insertion order and we re-insert on use, so the first is oldest).
        if (this.buckets.size >= this.maxBuckets) {
          const oldest = this.buckets.keys().next().value;
          if (oldest !== undefined) this.buckets.delete(oldest);
        }
      }
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, nowMs - bucket.lastRefillMs);
      bucket.tokens = Math.min(
        this.capacity,
        bucket.tokens + elapsed * this.refillPerMs
      );
      bucket.lastRefillMs = nowMs;
      // Re-insert so Map iteration order tracks recency (LRU eviction).
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSeconds: 0,
      };
    }

    const deficit = 1 - bucket.tokens;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(deficit / this.refillPerMs / 1000)
    );
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }
}

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

/**
 * Decides whether an error from an upstream call indicates upstream ill
 * health (and should count toward opening the circuit). Client-side errors
 * (HTTP 4xx other than 408/429, validation failures) do not: a caller asking
 * for a non-existent prompt must not lock everyone else out.
 */
export function isUpstreamFailure(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null
      ? (error as { status?: unknown }).status
      : undefined;
  if (typeof status === "number") {
    return status >= 500 || status === 408 || status === 429;
  }
  if (error instanceof Error) {
    if (error.name === "ToolTimeoutError") return false; // caller-side budget
    if (error.name === "UnsafeInputError") return false;
    if (error.name === "ResponseTooLargeError") return false; // query too broad
    if (error.name === "OutboundBlockedError") return false; // local policy
  }
  return true; // network errors, timeouts, unknown failures
}

/**
 * Lightweight circuit breaker around upstream Langfuse API requests.
 */
export class CircuitBreaker {
  private probeInFlight = false;
  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAtMs = 0;

  constructor(
    private readonly failureThreshold = 5,
    private readonly cooldownMs = 30_000,
    private readonly countsAsFailure: (error: unknown) => boolean = isUpstreamFailure
  ) {}

  getState(nowMs = Date.now()): CircuitState {
    if (this.state === "OPEN" && nowMs - this.openedAtMs >= this.cooldownMs) {
      this.state = "HALF_OPEN";
    }
    return this.state;
  }

  /**
   * Runs `operation` through the circuit breaker, failing fast while OPEN.
   */
  async execute<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.getState();
    if (current === "OPEN") {
      const waitSec = Math.max(
        1,
        Math.ceil((this.cooldownMs - (Date.now() - this.openedAtMs)) / 1000)
      );
      throw new Error(
        `Langfuse circuit breaker is OPEN after ${this.failureThreshold} consecutive failures. Retry in ~${waitSec}s.`
      );
    }
    // HALF_OPEN admits exactly one probe; concurrent callers fail fast.
    const isProbe = current === "HALF_OPEN";
    if (isProbe) {
      if (this.probeInFlight) {
        throw new Error("Langfuse circuit breaker is HALF_OPEN and a probe is in flight; retry shortly.");
      }
      this.probeInFlight = true;
    }

    try {
      const result = await operation();
      this.consecutiveFailures = 0;
      this.state = "CLOSED";
      return result;
    } catch (error) {
      if (!this.countsAsFailure(error)) {
        // The upstream answered; it is healthy even if the request was bad.
        if (this.state === "HALF_OPEN") this.state = "CLOSED";
        this.consecutiveFailures = 0;
        throw error;
      }
      this.consecutiveFailures += 1;
      if (
        this.state === "HALF_OPEN" ||
        this.consecutiveFailures >= this.failureThreshold
      ) {
        this.state = "OPEN";
        this.openedAtMs = Date.now();
      }
      throw error;
    } finally {
      if (isProbe) this.probeInFlight = false;
    }
  }
}
