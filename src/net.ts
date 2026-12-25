/**
 * Outbound host policy, enforced by `boundedFetch` for every request this
 * server makes (Langfuse REST, OTLP, AI Gateway, JWKS, audit webhook).
 *
 * The allowlist is built from the operator's own configuration plus
 * `MCP_OUTBOUND_ALLOWED_HOSTS`. Private and loopback hosts are fine when the
 * operator configured them (self-hosted Langfuse lives there). Cloud metadata
 * and link-local targets are always refused.
 */

import { isBlockedMetadataHost } from "./security.js";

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

/** Lower-cased `host` or `host:port` entries; `null` means no allowlist. */
let allowed: Set<string> | null = null;

const bareHost = (url: URL) => url.hostname.toLowerCase().replace(/^\[|\]$/g, "");

/** Normalizes an allowlist entry: a URL, `host:port` or bare host. */
export function normalizeHostEntry(entry: string): string | null {
  const raw = entry.trim().toLowerCase();
  if (!raw) return null;
  try {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
    return url.port ? `${bareHost(url)}:${url.port}` : bareHost(url);
  } catch {
    return null;
  }
}

/** Sets the process-wide allowlist. `null` turns it off (tests only). */
export function configureOutbound(hosts: Iterable<string> | null): void {
  allowed =
    hosts === null
      ? null
      : new Set([...hosts].map(normalizeHostEntry).filter((h): h is string => h !== null));
}

/** Current allowlist, for posture reporting. */
export function outboundAllowlist(): string[] | null {
  return allowed ? [...allowed].sort() : null;
}

/** Throws unless `target` may be called under the current policy. */
export function assertOutboundAllowed(target: string): void {
  const url = new URL(target);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new OutboundBlockedError(`${url.protocol}//${url.host}`);
  }
  if (isBlockedMetadataHost(url.href)) throw new OutboundBlockedError(url.host);
  if (allowed && !allowed.has(bareHost(url)) && !allowed.has(`${bareHost(url)}:${url.port}`)) {
    throw new OutboundBlockedError(url.host);
  }
}
