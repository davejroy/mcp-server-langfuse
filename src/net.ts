/**
 * Outbound HTTP for every call this server makes (Langfuse REST, OTLP, AI
 * Gateway, JWKS, audit webhook).
 *
 * - Every request has a timeout (`MCP_HTTP_TIMEOUT_MS`, default 15 s), so a
 *   hung upstream cannot pin a tool call or the audit path forever.
 * - Every request is checked against an outbound host allowlist built from the
 *   operator's own configuration (Langfuse base URLs, AI Gateway, JWKS, audit
 *   webhook, plus `MCP_OUTBOUND_ALLOWED_HOSTS`). Private and loopback ranges
 *   are allowed when the operator configured them: self-hosted Langfuse lives
 *   there. Cloud metadata and link-local targets are always refused.
 */

import { isBlockedMetadataHost } from "./security.js";

export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

/** Error raised when a request leaves the outbound allowlist. */
export class OutboundBlockedError extends Error {
  constructor(public readonly host: string) {
    super(
      `Outbound request to '${host}' blocked: host is not in the outbound allowlist. ` +
        `Add it to MCP_OUTBOUND_ALLOWED_HOSTS if it is intended.`
    );
    this.name = "OutboundBlockedError";
  }
}

/** Error raised when an outbound request exceeds its timeout. */
export class OutboundTimeoutError extends Error {
  constructor(public readonly host: string, public readonly timeoutMs: number) {
    super(`Request to '${host}' timed out after ${timeoutMs} ms.`);
    this.name = "OutboundTimeoutError";
  }
}

interface OutboundPolicy {
  timeoutMs: number;
  /** Lower-cased `host` or `host:port` entries; `null` disables the allowlist. */
  allowedHosts: Set<string> | null;
}

const policy: OutboundPolicy = {
  timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
  allowedHosts: null,
};

/** Returns the `host` and `host:port` keys for a URL, lower-cased. */
function hostKeys(url: URL): string[] {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return url.port ? [hostname, `${hostname}:${url.port}`] : [hostname];
}

/** Normalizes an allowlist entry: a URL, `host:port` or bare host. */
export function normalizeHostEntry(entry: string): string | null {
  const raw = entry.trim().toLowerCase();
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return url.port ? `${hostname}:${url.port}` : hostname;
  } catch {
    return null;
  }
}

/**
 * Configures the process-wide outbound policy. Call once at startup.
 * `allowedHosts` of `null` turns the allowlist off (tests only).
 */
export function configureOutbound(opts: {
  timeoutMs?: number;
  allowedHosts?: Iterable<string> | null;
}): void {
  if (opts.timeoutMs !== undefined) policy.timeoutMs = Math.max(1000, opts.timeoutMs);
  if (opts.allowedHosts === null) {
    policy.allowedHosts = null;
  } else if (opts.allowedHosts !== undefined) {
    const set = new Set<string>();
    for (const e of opts.allowedHosts) {
      const n = normalizeHostEntry(e);
      if (n) set.add(n);
    }
    policy.allowedHosts = set;
  }
}

/** Current outbound policy, for posture reporting. */
export function outboundPolicy(): { timeoutMs: number; allowedHosts: string[] | null } {
  return {
    timeoutMs: policy.timeoutMs,
    allowedHosts: policy.allowedHosts ? [...policy.allowedHosts].sort() : null,
  };
}

/** Throws unless `target` may be called under the current policy. */
export function assertOutboundAllowed(target: string | URL): URL {
  const url = typeof target === "string" ? new URL(target) : target;
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OutboundBlockedError(`${url.protocol}//${url.host}`);
  }
  if (isBlockedMetadataHost(url.href)) {
    throw new OutboundBlockedError(url.host);
  }
  if (policy.allowedHosts && !hostKeys(url).some((k) => policy.allowedHosts!.has(k))) {
    throw new OutboundBlockedError(url.host);
  }
  return url;
}

/**
 * `fetch` with the outbound allowlist and a timeout. Redirects are not
 * followed automatically, so a 3xx cannot bounce a credentialed request to a
 * host outside the allowlist.
 */
export async function safeFetch(
  target: string | URL,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const url = assertOutboundAllowed(target);
  const timeoutMs = init.timeoutMs ?? policy.timeoutMs;
  const { timeoutMs: _ignored, signal: callerSignal, ...rest } = init;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  try {
    return await fetch(url, { redirect: "manual", ...rest, signal });
  } catch (err) {
    if (timeoutSignal.aborted) throw new OutboundTimeoutError(url.host, timeoutMs);
    throw err;
  }
}
