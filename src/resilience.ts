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
 * In-memory token-bucket rate limiter keyed by client IP or auth token hash.
 */
export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(requestsPerMinute: number) {
    this.capacity = Math.max(1, requestsPerMinute);
    this.refillPerMs = this.capacity / 60_000;
  }

  /**
   * Consumes one token for `key` if available, returning retry metadata if denied.
   */
  consume(key: string, nowMs = Date.now()): RateLimitDecision {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, nowMs - bucket.lastRefillMs);
      bucket.tokens = Math.min(
        this.capacity,
        bucket.tokens + elapsed * this.refillPerMs
      );
      bucket.lastRefillMs = nowMs;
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
 * Lightweight circuit breaker around upstream Langfuse API requests.
 */
export class CircuitBreaker {
  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAtMs = 0;

  constructor(
    private readonly failureThreshold = 5,
    private readonly cooldownMs = 30_000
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

    try {
      const result = await operation();
      this.consecutiveFailures = 0;
      this.state = "CLOSED";
      return result;
    } catch (error) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.state = "OPEN";
        this.openedAtMs = Date.now();
      }
      throw error;
    }
  }
}
