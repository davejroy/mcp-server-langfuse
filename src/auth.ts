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
}

interface JwkEntry {
  kid?: string;
  kty: string;
  alg?: string;
  [key: string]: unknown;
}

const jwksCache = new Map<string, { keys: JwkEntry[]; fetchedAtMs: number }>();
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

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
  const res = await boundedFetch(jwksUri, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`Failed to fetch JWKS (${res.status})`);
  }
  const body = (await res.json()) as { keys?: JwkEntry[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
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
  const expOk = typeof claims.exp === "number" && claims.exp > nowSec;
  const audOk =
    !config.oauthAudience ||
    claims.aud === config.oauthAudience ||
    (Array.isArray(claims.aud) && claims.aud.includes(config.oauthAudience));
  return actualIssuer === expectedIssuer && expOk && audOk;
}

/**
 * Validates incoming Bearer credentials (async to support native JWKS signature
 * verification when `oauthJwksUri` is configured).
 */
export async function verifyHttpAuth(
  req: http.IncomingMessage,
  config: HttpAuthConfig
): Promise<{ authorized: boolean; clientKey: string }> {
  const remoteIp =
    (typeof req.headers["x-forwarded-for"] === "string"
      ? req.headers["x-forwarded-for"].split(",")[0]?.trim()
      : undefined) ??
    req.socket.remoteAddress ??
    "unknown";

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
