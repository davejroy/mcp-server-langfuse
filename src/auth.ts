/**
 * HTTP authentication, OAuth 2.1 (RFC 9728 Protected Resource Metadata), and
 * native Node.js cryptographic JWKS JWT verification (RS256/384/512, ES256/384/512).
 */

import crypto from "node:crypto";
import type http from "node:http";
import { boundedFetch } from "./guardrails.js";
import { isBlockedMetadataHost } from "./security.js";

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
}

/** Allowed clock skew for JWT exp / nbf / iat checks (seconds). */
export const JWT_CLOCK_SKEW_SECONDS = 60;

/** Expected audiences: explicit MCP_OAUTH_AUDIENCE, else the RFC 8707 resource. */
export function expectedAudiences(config: HttpAuthConfig): string[] {
  if (config.oauthAudience) return [config.oauthAudience];
  if (config.publicUrl) {
    const base = config.publicUrl.replace(/\/+$/, "");
    return [`${base}${config.httpPath}`, base];
  }
  return [];
}

interface JwkEntry {
  kid?: string;
  kty: string;
  alg?: string;
  [key: string]: unknown;
}

const jwksCache = new Map<string, { keys: JwkEntry[]; fetchedAtMs: number }>();
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
/** Negative cache: after a JWKS fetch failure, fail fast for this long. */
const JWKS_FAILURE_TTL_MS = 30 * 1000;
const jwksFailures = new Map<string, number>();

// SHA-384 exception to the SHA-512 house standard: RS384/ES384 are fixed by
// RFC 7518 (JWA) and chosen by the token issuer, so the digest must match the
// JWT "alg" header. SHA-512 variants (RS512/ES512) are accepted too.
const JWT_ALG_TO_DIGEST: Record<string, string> = {
  RS256: "SHA256",
  RS384: "SHA384",
  RS512: "SHA512",
  ES256: "SHA256",
  ES384: "SHA384",
  ES512: "SHA512",
};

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
  jwk: JwkEntry
): { valid: boolean; header?: Record<string, unknown>; payload?: Record<string, unknown> } {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };

  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const alg = typeof header.alg === "string" ? header.alg : "";
    const digest = JWT_ALG_TO_DIGEST[alg];
    if (!digest) return { valid: false };
    // The key must belong to the algorithm family, and if the JWK pins an
    // algorithm it must match the token header (no alg confusion).
    if (jwk.alg !== undefined && jwk.alg !== alg) return { valid: false };
    if ((alg.startsWith("RS") && jwk.kty !== "RSA") || (alg.startsWith("ES") && jwk.kty !== "EC")) {
      return { valid: false };
    }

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

async function fetchJwks(jwksUri: string): Promise<JwkEntry[]> {
  if (isBlockedMetadataHost(jwksUri)) {
    throw new Error("JWKS URI cannot target metadata/link-local addresses.");
  }
  const cached = jwksCache.get(jwksUri);
  if (cached && Date.now() - cached.fetchedAtMs < JWKS_CACHE_TTL_MS) {
    return cached.keys;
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

function validateJwtClaims(
  claims: Record<string, unknown>,
  config: HttpAuthConfig
): boolean {
  const expectedIssuer = (config.oauthIssuer ?? "").replace(/\/+$/, "");
  const actualIssuer =
    typeof claims.iss === "string" ? claims.iss.replace(/\/+$/, "") : "";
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
    audiences.length > 0 && tokenAud.some((a) => typeof a === "string" && audiences.includes(a.replace(/\/+$/, "")));
  return actualIssuer === expectedIssuer && expOk && nbfOk && iatOk && audOk;
}

/**
 * Client address for rate limiting and audit. X-Forwarded-For is honoured
 * only when explicitly trusted (MCP_TRUST_PROXY=true); otherwise a client
 * could rotate it to evade rate limits and grow the bucket map.
 */
export function clientIp(req: http.IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const first = typeof xff === "string" ? xff.split(",")[0]?.trim() : undefined;
    if (first) return first.slice(0, 64);
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Validates incoming Bearer credentials (async to support native JWKS signature
 * verification when `oauthJwksUri` is configured).
 */
export async function verifyHttpAuth(
  req: http.IncomingMessage,
  config: HttpAuthConfig
): Promise<{ authorized: boolean; clientKey: string }> {
  const remoteIp = clientIp(req, config.trustProxy === true);

  if (!config.authToken && !config.oauthIssuer) {
    return { authorized: true, clientKey: remoteIp };
  }

  const header = req.headers.authorization;
  if (!header) return { authorized: false, clientKey: remoteIp };

  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return { authorized: false, clientKey: remoteIp };
  }

  if (config.authToken && timingSafeTokenEqual(token, config.authToken)) {
    return { authorized: true, clientKey: `bearer:${remoteIp}` };
  }
  if (token.length > 16_384) return { authorized: false, clientKey: remoteIp };

  // Native cryptographic JWKS verification (preferred over trustProxyJwt)
  if (config.oauthIssuer && config.oauthJwksUri) {
    try {
      const keys = await fetchJwks(config.oauthJwksUri);
      const tokenParts = token.split(".");
      const rawHeader =
        tokenParts.length === 3
          ? (JSON.parse(
              Buffer.from(tokenParts[0], "base64url").toString("utf8")
            ) as Record<string, unknown>)
          : {};
      const candidates =
        typeof rawHeader.kid === "string"
          ? keys.filter((k) => k.kid === rawHeader.kid)
          : keys;

      for (const jwk of candidates) {
        const res = verifyJwtSignatureWithJwk(token, jwk);
        if (res.valid && res.payload && validateJwtClaims(res.payload, config)) {
          const sub =
            typeof res.payload.sub === "string" ? res.payload.sub : remoteIp;
          return { authorized: true, clientKey: `jwks:${sub}` };
        }
      }
    } catch {
      return { authorized: false, clientKey: remoteIp };
    }
    // JWKS verification is configured and did not succeed: fail closed. Never
    // fall through to the unsigned trustProxyJwt path.
    return { authorized: false, clientKey: remoteIp };
  }

  if (config.oauthIssuer && config.trustProxyJwt) {
    const parts = token.split(".");
    if (parts.length === 3) {
      try {
        const claims = JSON.parse(
          Buffer.from(parts[1], "base64url").toString("utf8")
        ) as Record<string, unknown>;
        if (validateJwtClaims(claims, config)) {
          const sub = typeof claims.sub === "string" ? claims.sub : remoteIp;
          return { authorized: true, clientKey: `oauth:${sub}` };
        }
      } catch {
        return { authorized: false, clientKey: remoteIp };
      }
    }
  }

  return { authorized: false, clientKey: remoteIp };
}
