/**
 * HTTP authentication, OAuth 2.1 (RFC 9728 Protected Resource Metadata), and
 * native Node.js cryptographic JWKS JWT verification (RS256/384/512, ES256/384/512).
 */

import crypto from "node:crypto";
import type http from "node:http";
import { boundedFetch } from "./guardrails.js";
import { isBlockedMetadataHost } from "./security.js";
import { trimSlashes } from "./url.js";

export interface HttpAuthConfig {
  /** Static Bearer token (optional, compared in constant time). */
  authToken?: string;
  /** OAuth 2.1 Authorization Server issuer URL (e.g. Authentik / Auth0 / Okta). */
  oauthIssuer?: string;
  /** Optional explicit JWKS URI; if omitted, discovered via OIDC metadata. */
  oauthJwksUri?: string;
  /** Expected OAuth audience / resource identifier (defaults to publicUrl). */
  oauthAudience?: string;
  /** Public HTTPS base URL of this MCP server (e.g. https://mcp.example.com). */
  publicUrl?: string;
  /** MCP endpoint path (e.g. /mcp). */
  httpPath: string;
  /**
   * Must be true ONLY when an upstream reverse proxy already cryptographically
   * verifies JWT signatures (e.g. Authentik / Cloudflare Access ForwardAuth).
   */
  trustProxyJwt?: boolean;
  /**
   * Honour X-Forwarded-For for the client key (rate limiting / audit actor).
   * Only safe behind a reverse proxy that overwrites the header.
   */
  trustProxy?: boolean;
  /** Exact proxy IPs whose X-Forwarded-For is believed. Takes precedence over `trustProxy`. */
  trustedProxies?: readonly string[];
  /** JWT algorithms accepted (default: all supported). */
  allowedAlgs?: readonly string[];
  /** Refuse OAuth tokens without mcp:read or mcp:write (default true). */
  requireScopes?: boolean;
}

export type GrantedAccess = "read" | "write";

export interface HttpAuthResult {
  authorized: boolean;
  /** Stable key for rate limiting and session binding. */
  clientKey: string;
  /** Access granted to the caller; absent when not authorized. */
  access?: GrantedAccess;
  /** The token is valid but carries no usable scope (HTTP 403, not 401). */
  insufficientScope?: boolean;
}

/** Allowed clock skew for JWT exp / nbf / iat checks (seconds). */
export const JWT_CLOCK_SKEW_SECONDS = 60;

/** Expected audiences: explicit MCP_OAUTH_AUDIENCE, else the RFC 8707 resource. */
export function expectedAudiences(config: HttpAuthConfig): string[] {
  if (config.oauthAudience) return [config.oauthAudience];
  if (config.publicUrl) {
    const base = trimSlashes(config.publicUrl);
    return [`${base}${config.httpPath}`, base];
  }
  return [];
}

interface JwkEntry {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  crv?: string;
  [key: string]: unknown;
}

const jwksCache = new Map<string, { keys: JwkEntry[]; fetchedAtMs: number }>();
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
/** Negative cache: after a JWKS fetch failure, fail fast for this long. */
const JWKS_FAILURE_TTL_MS = 30 * 1000;
const jwksFailures = new Map<string, number>();
/** Minimum gap between early refreshes triggered by an unknown `kid`. */
const JWKS_MIN_REFRESH_MS = 60 * 1000;

/** Test hook: forget cached key sets. */
export function clearJwksCache(): void {
  jwksCache.clear();
  jwksFailures.clear();
}

// SHA-384 exception to the SHA-512 house standard: RS384/ES384 are fixed by
// RFC 7518 (JWA) and chosen by the token issuer, so the digest must match the
// JWT "alg" header. SHA-512 variants (RS512/ES512) are accepted too.
const JWT_ALGS: Record<string, { digest: string; kty: "RSA" | "EC"; crv?: string }> = {
  RS256: { digest: "SHA256", kty: "RSA" },
  RS384: { digest: "SHA384", kty: "RSA" },
  RS512: { digest: "SHA512", kty: "RSA" },
  ES256: { digest: "SHA256", kty: "EC", crv: "P-256" },
  ES384: { digest: "SHA384", kty: "EC", crv: "P-384" },
  ES512: { digest: "SHA512", kty: "EC", crv: "P-521" },
};

/** True when `jwk` may verify a token signed with `alg` (no algorithm confusion). */
export function jwkMatchesAlg(jwk: JwkEntry, alg: string): boolean {
  const spec = Object.hasOwn(JWT_ALGS, alg) ? JWT_ALGS[alg] : undefined;
  return (
    spec !== undefined &&
    jwk.kty === spec.kty &&
    (spec.crv === undefined || jwk.crv === spec.crv) &&
    (jwk.alg === undefined || jwk.alg === alg) &&
    (jwk.use === undefined || jwk.use === "sig")
  );
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks on
 * static Bearer tokens.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verifies a JWT's cryptographic signature against a provided JWK using Node's
 * built-in `node:crypto` (zero external JWT dependencies).
 */
export function verifyJwtSignatureWithJwk(
  token: string,
  jwk: JwkEntry,
  allowedAlgs: readonly string[] = Object.keys(JWT_ALGS)
): { valid: boolean; header?: Record<string, unknown>; payload?: Record<string, unknown> } {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };

  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const alg = typeof header.alg === "string" ? header.alg : "";
    if (!allowedAlgs.includes(alg) || !jwkMatchesAlg(jwk, alg)) return { valid: false };
    const { digest } = JWT_ALGS[alg];

    const publicKey = crypto.createPublicKey({
      key: jwk as unknown as crypto.JsonWebKey,
      format: "jwk",
    });
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    const signature = Buffer.from(parts[2], "base64url");

    const valid = alg.startsWith("ES")
      ? crypto.verify(
          digest,
          signingInput,
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          signature
        )
      : crypto.verify(digest, signingInput, publicKey, signature);

    return { valid, header, payload };
  } catch {
    return { valid: false };
  }
}

/** Key set for `jwksUri`, refreshed early (at most once a minute) if `kid` is not in it. */
async function fetchJwks(jwksUri: string, kid?: string): Promise<JwkEntry[]> {
  if (isBlockedMetadataHost(jwksUri)) {
    throw new Error("JWKS URI cannot target metadata/link-local addresses.");
  }
  const cached = jwksCache.get(jwksUri);
  if (cached) {
    const age = Date.now() - cached.fetchedAtMs;
    const known = kid === undefined || cached.keys.some((k) => k.kid === kid);
    if (age < (known ? JWKS_CACHE_TTL_MS : JWKS_MIN_REFRESH_MS)) return cached.keys;
  }
  const failedAt = jwksFailures.get(jwksUri);
  if (failedAt !== undefined && Date.now() - failedAt < JWKS_FAILURE_TTL_MS) {
    throw new Error("JWKS recently unavailable (negative cache).");
  }
  let body: { keys?: JwkEntry[] };
  try {
    const res = await boundedFetch(
      jwksUri,
      { headers: { Accept: "application/json" } },
      { timeoutMs: 10_000, maxResponseBytes: 512 * 1024 }
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch JWKS (${res.status})`);
    }
    body = (await res.json()) as { keys?: JwkEntry[] };
  } catch (err) {
    jwksFailures.set(jwksUri, Date.now());
    throw err;
  }
  jwksFailures.delete(jwksUri);
  const keys = Array.isArray(body.keys) ? body.keys.slice(0, 50) : [];
  jwksCache.set(jwksUri, { keys, fetchedAtMs: Date.now() });
  return keys;
}

export function buildProtectedResourceMetadata(
  config: HttpAuthConfig
): Record<string, unknown> | null {
  if (!config.oauthIssuer) return null;
  const resourceBase = trimSlashes(config.publicUrl ?? "");
  return {
    resource: resourceBase ? `${resourceBase}${config.httpPath}` : config.httpPath,
    authorization_servers: [trimSlashes(config.oauthIssuer)],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:read", "mcp:write"],
  };
}

export function buildWwwAuthenticateHeader(config: HttpAuthConfig, insufficientScope = false): string {
  const parts = ['Bearer realm="mcp-server-langfuse"'];
  // RFC 6750: tells an OAuth client to ask for more scope, not a new login.
  if (insufficientScope) parts.push('error="insufficient_scope"', 'scope="mcp:read mcp:write"');
  if (config.oauthIssuer && config.publicUrl) {
    const metaUrl = `${trimSlashes(config.publicUrl)}/.well-known/oauth-protected-resource`;
    parts.push(`resource_metadata="${metaUrl}"`);
  }
  return parts.join(", ");
}

function validateJwtClaims(
  claims: Record<string, unknown>,
  config: HttpAuthConfig
): boolean {
  const expectedIssuer = trimSlashes(config.oauthIssuer ?? "");
  const actualIssuer =
    typeof claims.iss === "string" ? trimSlashes(claims.iss) : "";
  const nowSec = Math.floor(Date.now() / 1000);
  const skew = JWT_CLOCK_SKEW_SECONDS;
  const expOk = typeof claims.exp === "number" && claims.exp + skew > nowSec;
  const nbfOk = claims.nbf === undefined || (typeof claims.nbf === "number" && claims.nbf - skew <= nowSec);
  const iatOk = claims.iat === undefined || (typeof claims.iat === "number" && claims.iat - skew <= nowSec);
  // Audience is mandatory (fail closed): a token minted for another app at
  // the same issuer must not be accepted (cf. GHSA-rvq5-wwqv-78pq).
  const audiences = expectedAudiences(config);
  const tokenAud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const audOk =
    audiences.length > 0 && tokenAud.some((a) => typeof a === "string" && audiences.includes(trimSlashes(a)));
  return actualIssuer === expectedIssuer && expOk && nbfOk && iatOk && audOk;
}

/** Reads `scope` (space separated) and `scp` (array or string) claims. */
export function extractScopes(claims: Record<string, unknown>): Set<string> {
  const values = [claims.scope, claims.scp].flat();
  return new Set(
    values.flatMap((v) => (typeof v === "string" ? v.split(/\s+/).filter(Boolean) : []))
  );
}

/** Maps scopes to access. `mcp:write` implies read. */
export function accessFromScopes(scopes: Set<string>, requireScopes: boolean): GrantedAccess | null {
  if (scopes.has("mcp:write")) return "write";
  if (scopes.has("mcp:read")) return "read";
  return requireScopes ? null : "write";
}

const normalizeIp = (ip: string): string => ip.trim().replace(/^::ffff:/i, "");

/**
 * Client address for rate limiting and audit. X-Forwarded-For is honoured
 * only when explicitly trusted; otherwise a client could rotate it to evade
 * rate limits and grow the bucket map.
 *
 * - `trustedProxies` (preferred): only when the TCP peer is a listed proxy,
 *   and then the right-most hop that is not a listed proxy, so a client cannot
 *   spoof its address by prepending.
 * - `trustProxy`: the first hop. Safe only if the proxy overwrites the header.
 */
export function clientIp(
  req: http.IncomingMessage,
  trustProxy: boolean,
  trustedProxies: readonly string[] = []
): string {
  const peer = req.socket.remoteAddress ?? "unknown";
  const xff = req.headers["x-forwarded-for"];
  const hops = typeof xff === "string" ? xff.split(",").map(normalizeIp).filter(Boolean) : [];
  if (trustedProxies.length > 0) {
    const trusted = new Set(trustedProxies.map(normalizeIp));
    if (!trusted.has(normalizeIp(peer))) return peer;
    return (hops.toReversed().find((h) => !trusted.has(h)) ?? peer).slice(0, 64);
  }
  if (trustProxy && hops[0]) return hops[0].slice(0, 64);
  return peer;
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Validates incoming Bearer credentials. Never throws, and fails closed: when
 * JWKS verification is configured, an unverified token is never accepted
 * through the unsigned trustProxyJwt path.
 */
export async function verifyHttpAuth(
  req: http.IncomingMessage,
  config: HttpAuthConfig
): Promise<HttpAuthResult> {
  const remoteIp = clientIp(req, config.trustProxy === true, config.trustedProxies);
  const denied: HttpAuthResult = { authorized: false, clientKey: remoteIp };

  if (!config.authToken && !config.oauthIssuer) {
    return { authorized: true, clientKey: remoteIp, access: "write" };
  }

  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return denied;

  if (config.authToken && timingSafeTokenEqual(token, config.authToken)) {
    return { authorized: true, clientKey: `bearer:${remoteIp}`, access: "write" };
  }
  if (!config.oauthIssuer || token.length > 16_384) return denied;

  const parts = token.split(".");
  const header = parts.length === 3 ? decodeSegment(parts[0]) : null;
  if (!header) return denied;
  const allowedAlgs = config.allowedAlgs ?? Object.keys(JWT_ALGS);

  /** Applies claim and scope checks to a payload whose signature is settled. */
  const acceptClaims = (claims: Record<string, unknown>, prefix: string): HttpAuthResult => {
    if (!validateJwtClaims(claims, config)) return denied;
    const access = accessFromScopes(extractScopes(claims), config.requireScopes ?? true);
    if (!access) return { ...denied, insufficientScope: true };
    const sub = typeof claims.sub === "string" && claims.sub ? claims.sub : remoteIp;
    return { authorized: true, clientKey: `${prefix}:${sub}`, access };
  };

  if (config.oauthJwksUri) {
    try {
      const kid = typeof header.kid === "string" ? header.kid : undefined;
      const keys = await fetchJwks(config.oauthJwksUri, kid);
      for (const jwk of kid === undefined ? keys : keys.filter((k) => k.kid === kid)) {
        const res = verifyJwtSignatureWithJwk(token, jwk, allowedAlgs);
        if (res.valid && res.payload) return acceptClaims(res.payload, "jwks");
      }
    } catch {
      // Key set unavailable: fail closed.
    }
    return denied;
  }

  if (config.trustProxyJwt && allowedAlgs.includes(String(header.alg))) {
    const claims = decodeSegment(parts[1]);
    if (claims) return acceptClaims(claims, "oauth");
  }
  return denied;
}
