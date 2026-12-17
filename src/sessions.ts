/**
 * Bounded registry for stateful Streamable HTTP sessions.
 *
 * - Hard cap on concurrent sessions (`maxSessions`); `tryReserve()` fails
 *   when full so the HTTP layer answers 503 instead of growing without bound.
 * - Idle sessions (no request for `idleMs`) are evicted by `sweep()`, which
 *   the HTTP server runs on an unref'd interval.
 * - Each session is bound to the authenticated principal that created it;
 *   a request presenting another principal's session ID is refused.
 */

export interface ClosableSession {
  close(): Promise<void> | void;
}

interface Entry<T extends ClosableSession> {
  value: T;
  owner: string;
  lastSeenMs: number;
}

export class SessionManager<T extends ClosableSession> {
  private readonly sessions = new Map<string, Entry<T>>();
  private reserved = 0;

  constructor(
    private readonly maxSessions: number,
    private readonly idleMs: number,
    private readonly now: () => number = Date.now
  ) {}

  get size(): number {
    return this.sessions.size;
  }

  /** Sessions plus in-progress initializations. */
  get occupancy(): number {
    return this.sessions.size + this.reserved;
  }

  /**
   * Reserves a slot for a session being initialized. Sweeps idle sessions
   * first when at capacity. Returns false when no slot is available.
   */
  tryReserve(): boolean {
    if (this.occupancy >= this.maxSessions) this.sweep();
    if (this.occupancy >= this.maxSessions) return false;
    this.reserved += 1;
    return true;
  }

  /** Releases a reservation that did not turn into a session. */
  release(): void {
    if (this.reserved > 0) this.reserved -= 1;
  }

  /** Converts a reservation into a registered session. */
  add(id: string, owner: string, value: T): void {
    this.release();
    this.sessions.set(id, { value, owner, lastSeenMs: this.now() });
  }

  /**
   * Looks up a session for `owner`, refreshing its idle timer. Returns
   * `"forbidden"` when the session belongs to another principal.
   */
  get(id: string, owner: string): T | undefined | "forbidden" {
    const entry = this.sessions.get(id);
    if (!entry) return undefined;
    if (entry.owner !== owner) return "forbidden";
    entry.lastSeenMs = this.now();
    return entry.value;
  }

  /** Removes a session without closing it (it closed itself). */
  forget(id: string): void {
    this.sessions.delete(id);
  }

  /** Closes and removes one session. */
  async evict(id: string): Promise<void> {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.sessions.delete(id);
    try {
      await entry.value.close();
    } catch {
      // best effort
    }
  }

  /** Evicts sessions idle for longer than `idleMs`. Returns evicted count. */
  sweep(): number {
    const cutoff = this.now() - this.idleMs;
    let evicted = 0;
    for (const [id, entry] of this.sessions) {
      if (entry.lastSeenMs <= cutoff) {
        void this.evict(id);
        evicted += 1;
      }
    }
    return evicted;
  }

  /** Closes every session (shutdown). */
  async closeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.all(ids.map((id) => this.evict(id)));
  }
}
