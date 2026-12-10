/**
 * HTTP authentication and OAuth 2.1 (RFC 9728 Protected Resource Metadata)
 * helpers for remote Streamable HTTP MCP clients (ChatGPT, Codex, Claude Code).
 */

import crypto from "node:crypto";
import type http from "node:http";

export interface HttpAuthConfig {
  /** Static Bearer token (optional, compared in constant time). */
  authToken?: string;
  /** OAuth 2.1 Authorization Server issuer URL (e.g. Authentik / Auth0 / Okta). */
  oauthIssuer?: string;
  /** Expected OAuth audience / resource identifier (defaults to publicUrl). */
  oauthAudience?: string;
  /** Public HTTPS base URL of this MCP server (e.g. https://mcp.example.com). */
  publicUrl?: string;
  /** MCP endpoint path (e.g. /mcp). */
  httpPath: string;
  /**
   * Must be explicitly set to true ONLY when a trusted reverse proxy / IdP
   * (e.g. Authentik, Cloudflare Access, Traefik ForwardAuth) cryptographically
   * verifies JWT signatures before forwarding requests to this server.
   * Defaults to false (fail-closed) to prevent forged unsigned JWTs.
   */
  trustProxyJwt?: boolean;
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks on
 * static Bearer tokens.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    // Compare against expected anyway to avoid leaking length via fast exit
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Builds the RFC 9728 `/.well-known/oauth-protected-resource` JSON document
 * so ChatGPT and Codex can discover the configured OAuth 2.1 Authorization Server.
 */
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

/**
 * Builds the `WWW-Authenticate` header for 401 responses, pointing OAuth 2.1
 * clients to the protected resource metadata endpoint when configured.
 */
export function buildWwwAuthenticateHeader(config: HttpAuthConfig): string {
  if (config.oauthIssuer && config.publicUrl) {
    const metaUrl = `${config.publicUrl.replace(/\/+$/, "")}/.well-known/oauth-protected-resource`;
    return `Bearer realm="mcp-server-langfuse", resource_metadata="${metaUrl}"`;
  }
  return 'Bearer realm="mcp-server-langfuse"';
}

/**
 * Validates incoming Bearer credentials.
 * - Static `MCP_AUTH_TOKEN` is checked with constant-time comparison.
 * - OAuth JWT claim checks are ONLY accepted when `trustProxyJwt` is explicitly
 *   enabled (indicating an upstream reverse proxy already verified the JWT
 *   signature); otherwise OAuth Bearer tokens fail closed.
 */
export function verifyHttpAuth(
  req: http.IncomingMessage,
  config: HttpAuthConfig
): { authorized: boolean; clientKey: string } {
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

  if (config.oauthIssuer && config.trustProxyJwt) {
    const claims = decodeJwtPayload(token);
    if (!claims) return { authorized: false, clientKey: remoteIp };

    const expectedIssuer = config.oauthIssuer.replace(/\/+$/, "");
    const actualIssuer =
      typeof claims.iss === "string" ? claims.iss.replace(/\/+$/, "") : "";
    const nowSec = Math.floor(Date.now() / 1000);
    const expOk = typeof claims.exp === "number" && claims.exp > nowSec;
    const audOk =
      !config.oauthAudience ||
      claims.aud === config.oauthAudience ||
      (Array.isArray(claims.aud) && claims.aud.includes(config.oauthAudience));

    if (actualIssuer === expectedIssuer && expOk && audOk) {
      const sub = typeof claims.sub === "string" ? claims.sub : remoteIp;
      return { authorized: true, clientKey: `oauth:${sub}` };
    }
  }

  return { authorized: false, clientKey: remoteIp };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
