/**
 * HTTP authentication, OAuth 2.1 (RFC 9728 Protected Resource Metadata), and
 * native Node.js cryptographic JWKS JWT verification (RS256/384/512, ES256/384/512).
 *
 * v3 hardening:
 * - Only algorithms on the operator's allowlist are accepted, and each JWK must
 *   match the token's algorithm (key type, curve, declared alg, use).
 * - `exp`, `nbf`, `iss` and `aud` are all enforced; an audience is mandatory.
 * - OAuth scopes map to read or write access (`mcp:read`, `mcp:write`).
 * - X-Forwarded-For is honoured only when the TCP peer is a trusted proxy.
 */

import crypto from "node:crypto";
import type http from "node:http";
import { safeFetch } from "./net.js";
import { isBlockedMetadataHost } from "./security.js";

export type GrantedAccess = "read" | "write";

export interface HttpAuthConfig {
  /** Static Bearer token (optional, compared in constant time). */
  authToken?: string;
  /** OAuth 2.1 Authorization Server issuer URL (e.g. Authentik / Auth0 / Okta). */
  oauthIssuer?: string;
  /** Optional explicit JWKS URI. */
  oauthJwksUri?: string;
  /** Expected OAuth audience / resource identifier. Required when OAuth is on. */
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
  /** JWT algorithms accepted. Defaults to all supported algorithms. */
  allowedAlgs?: readonly string[];
  /** When true (default), a JWT without an mcp:read or mcp:write scope is refused. */
  requireScopes?: boolean;
  /** Peer addresses whose X-Forwarded-For header is believed. */
  trustedProxies?: readonly string[];
}

export interface HttpAuthResult {
  authorized: boolean;
  /** Stable key for rate limiting and session binding. */
  clientKey: string;
  /** Access granted to the caller; absent when not authorized. */
  access?: GrantedAccess;
  /** Short reason for a refusal, safe to log (never contains the token). */
  reason?: string;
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
/** Minimum gap between forced refreshes when a token names an unknown `kid`. */
const JWKS_MIN_REFRESH_MS = 60 * 1000;
/** Allowed clock skew for exp / nbf checks. */
const CLOCK_SKEW_SEC = 60;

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
const DEFAULT_ALGS = Object.keys(JWT_ALGS);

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

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** True when `jwk` may verify a token signed with `alg`. */
export function jwkMatchesAlg(jwk: JwkEntry, alg: string): boolean {
  const spec = JWT_ALGS[alg];
  if (!spec) return false;
  if (jwk.kty !== spec.kty) return false;
  if (spec.crv && jwk.crv !== spec.crv) return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  return true;
}

/**
 * Verifies a JWT's cryptographic signature against a provided JWK using Node's
 * built-in `node:crypto` (zero external JWT dependencies). The algorithm must be
 * on `allowedAlgs` and must match the key.
 */
export function verifyJwtSignatureWithJwk(
  token: string,
  jwk: JwkEntry,
  allowedAlgs: readonly string[] = DEFAULT_ALGS
): { valid: boolean; header?: Record<string, unknown>; payload?: Record<string, unknown> } {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };

  const header = decodeSegment(parts[0]);
  const payload = decodeSegment(parts[1]);
  if (!header || !payload) return { valid: false };
  const alg = typeof header.alg === "string" ? header.alg : "";
  const spec = JWT_ALGS[alg];
  if (!spec || !allowedAlgs.includes(alg) || !jwkMatchesAlg(jwk, alg)) {
    return { valid: false };
  }

  try {
    const publicKey = crypto.createPublicKey({
      key: jwk as unknown as crypto.JsonWebKey,
      format: "jwk",
    });
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    const signature = Buffer.from(parts[2], "base64url");

    const valid =
      spec.kty === "EC"
        ? crypto.verify(
            spec.digest,
            signingInput,
            { key: publicKey, dsaEncoding: "ieee-p1363" },
            signature
          )
        : crypto.verify(spec.digest, signingInput, publicKey, signature);

    return { valid, header, payload };
  } catch {
    return { valid: false };
  }
}

async function fetchJwks(jwksUri: string, force = false): Promise<JwkEntry[]> {
  if (isBlockedMetadataHost(jwksUri)) {
    throw new Error("JWKS URI cannot target metadata/link-local addresses.");
  }
  const cached = jwksCache.get(jwksUri);
  const age = cached ? Date.now() - cached.fetchedAtMs : Infinity;
  if (cached && (age < JWKS_CACHE_TTL_MS && (!force || age < JWKS_MIN_REFRESH_MS))) {
    return cached.keys;
  }
  const res = await safeFetch(jwksUri, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`Failed to fetch JWKS (${res.status})`);
  }
  const body = (await res.json()) as { keys?: JwkEntry[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(jwksUri, { keys, fetchedAtMs: Date.now() });
  return keys;
}

/** Test hook: forget cached key sets. */
export function clearJwksCache(): void {
  jwksCache.clear();
}

export function buildProtectedResourceMetadata(
  config: HttpAuthConfig
): Record<string, unknown> | null {
  if (!config.oauthIssuer) return null;
  const resourceBase = (config.publicUrl ?? "").replace(/\/+$/, "");
  return {
    resource: resourceBase ? `${resourceBase}${config.httpPath}` : config.httpPath,
    authorization_servers: [config.oauthIssuer.replace(/\/+$/, "")],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:read", "mcp:write"],
  };
}

export function buildWwwAuthenticateHeader(config: HttpAuthConfig): string {
  if (config.oauthIssuer && config.publicUrl) {
    const metaUrl = `${config.publicUrl.replace(/\/+$/, "")}/.well-known/oauth-protected-resource`;
    return `Bearer realm="mcp-server-langfuse", resource_metadata="${metaUrl}"`;
  }
  return 'Bearer realm="mcp-server-langfuse"';
}

/** Checks iss, exp, nbf and aud. Returns a refusal reason or null when valid. */
export function checkJwtClaims(
  claims: Record<string, unknown>,
  config: HttpAuthConfig,
  nowSec = Math.floor(Date.now() / 1000)
): string | null {
  const expectedIssuer = (config.oauthIssuer ?? "").replace(/\/+$/, "");
  const actualIssuer = typeof claims.iss === "string" ? claims.iss.replace(/\/+$/, "") : "";
  if (!expectedIssuer || actualIssuer !== expectedIssuer) return "issuer mismatch";
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SEC <= nowSec) return "token expired";
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf - CLOCK_SKEW_SEC > nowSec)) {
    return "token not yet valid";
  }
  if (!config.oauthAudience) return "no audience configured";
  const audOk =
    claims.aud === config.oauthAudience ||
    (Array.isArray(claims.aud) && claims.aud.includes(config.oauthAudience));
  if (!audOk) return "audience mismatch";
  return null;
}

/** Reads `scope` (space separated) and `scp` (array or string) claims. */
export function extractScopes(claims: Record<string, unknown>): Set<string> {
  const scopes = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string") {
      for (const s of value.split(/\s+/)) if (s) scopes.add(s);
    } else if (Array.isArray(value)) {
      for (const s of value) if (typeof s === "string" && s) scopes.add(s);
    }
  };
  add(claims.scope);
  add(claims.scp);
  return scopes;
}

/** Maps scopes to access. `mcp:write` implies read. */
export function accessFromScopes(
  scopes: Set<string>,
  requireScopes: boolean
): GrantedAccess | null {
  if (scopes.has("mcp:write")) return "write";
  if (scopes.has("mcp:read")) return "read";
  return requireScopes ? null : "write";
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

/**
 * Client address for rate limiting. X-Forwarded-For is used only when the TCP
 * peer is a trusted proxy; then the right-most address that is not itself a
 * trusted proxy is taken, so a client cannot spoof its key by prepending.
 */
export function clientAddress(
  req: http.IncomingMessage,
  trustedProxies: readonly string[] = []
): string {
  const peer = normalizeIp(req.socket?.remoteAddress ?? "unknown");
  const trusted = new Set(trustedProxies.map(normalizeIp));
  if (!trusted.has(peer)) return peer;
  const xff = req.headers["x-forwarded-for"];
  const raw = Array.isArray(xff) ? xff.join(",") : xff;
  if (typeof raw !== "string" || !raw.trim()) return peer;
  const hops = raw.split(",").map(normalizeIp).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!trusted.has(hops[i])) return hops[i];
  }
  return hops[0] ?? peer;
}

function subjectOf(claims: Record<string, unknown>, fallback: string): string {
  return typeof claims.sub === "string" && claims.sub ? claims.sub : fallback;
}

/**
 * Validates incoming Bearer credentials. Never throws.
 */
export async function verifyHttpAuth(
  req: http.IncomingMessage,
  config: HttpAuthConfig
): Promise<HttpAuthResult> {
  const remoteIp = clientAddress(req, config.trustedProxies);
  const deny = (reason: string): HttpAuthResult => ({ authorized: false, clientKey: remoteIp, reason });

  if (!config.authToken && !config.oauthIssuer) {
    return { authorized: true, clientKey: remoteIp, access: "write" };
  }

  const header = req.headers.authorization;
  if (!header) return deny("missing credentials");

  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return deny("not a bearer token");

  if (config.authToken && timingSafeTokenEqual(token, config.authToken)) {
    return { authorized: true, clientKey: `bearer:${remoteIp}`, access: "write" };
  }

  if (!config.oauthIssuer) return deny("invalid token");

  const allowedAlgs = config.allowedAlgs && config.allowedAlgs.length > 0 ? config.allowedAlgs : DEFAULT_ALGS;
  const requireScopes = config.requireScopes ?? true;
  const parts = token.split(".");
  if (parts.length !== 3) return deny("malformed token");
  const rawHeader = decodeSegment(parts[0]);
  if (!rawHeader || typeof rawHeader.alg !== "string" || !allowedAlgs.includes(rawHeader.alg)) {
    return deny("algorithm not allowed");
  }

  const grant = (claims: Record<string, unknown>, prefix: string): HttpAuthResult => {
    const problem = checkJwtClaims(claims, config);
    if (problem) return deny(problem);
    const access = accessFromScopes(extractScopes(claims), requireScopes);
    if (!access) return deny("missing mcp:read or mcp:write scope");
    return { authorized: true, clientKey: `${prefix}:${subjectOf(claims, remoteIp)}`, access };
  };

  // Native cryptographic JWKS verification (preferred over trustProxyJwt).
  if (config.oauthJwksUri) {
    try {
      const kid = typeof rawHeader.kid === "string" ? rawHeader.kid : undefined;
      let keys = await fetchJwks(config.oauthJwksUri);
      if (kid && !keys.some((k) => k.kid === kid)) {
        keys = await fetchJwks(config.oauthJwksUri, true);
      }
      const candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
      for (const jwk of candidates) {
        const res = verifyJwtSignatureWithJwk(token, jwk, allowedAlgs);
        if (res.valid && res.payload) return grant(res.payload, "jwks");
      }
      return deny("signature not verified");
    } catch {
      return deny("key set unavailable");
    }
  }

  if (config.trustProxyJwt) {
    const claims = decodeSegment(parts[1]);
    if (!claims) return deny("malformed token");
    return grant(claims, "oauth");
  }

  return deny("no verifier configured");
}
