/**
 * HTTP authentication and OAuth 2.1 (RFC 9728 Protected Resource Metadata)
 * helpers for remote Streamable HTTP MCP clients (ChatGPT, Codex, Claude Code).
 */

import type http from "node:http";

export interface HttpAuthConfig {
  /** Static Bearer token (optional). */
  authToken?: string;
  /** OAuth 2.1 Authorization Server issuer URL (e.g. Authentik / Auth0 / Okta). */
  oauthIssuer?: string;
  /** Expected OAuth audience / resource identifier (defaults to publicUrl). */
  oauthAudience?: string;
  /** Public HTTPS base URL of this MCP server (e.g. https://mcp.example.com). */
  publicUrl?: string;
  /** MCP endpoint path (e.g. /mcp). */
  httpPath: string;
}

/**
 * Builds the RFC 9728 `/.well-known/oauth-protected-resource` JSON document
 * so ChatGPT and Codex can discover the configured OAuth 2.1 Authorization Server
 * (supporting CIMD / DCR flows).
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
 * Validates incoming Bearer credentials against either a configured static
 * `MCP_AUTH_TOKEN` or (when `MCP_OAUTH_ISSUER` is configured) a JWT whose
 * `iss`, `exp`, and optional `aud` claims match.
 *
 * Note: For full cryptographic JWKS verification in production, terminate OAuth
 * JWT validation at your reverse proxy / identity provider (e.g. Authentik,
 * Cloudflare Access, or Traefik ForwardAuth) in front of this service.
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

  if (config.authToken && token === config.authToken) {
    return { authorized: true, clientKey: `bearer:${remoteIp}` };
  }

  if (config.oauthIssuer) {
    const claims = decodeJwtPayload(token);
    if (!claims) return { authorized: false, clientKey: remoteIp };

    const expectedIssuer = config.oauthIssuer.replace(/\/+$/, "");
    const actualIssuer =
      typeof claims.iss === "string" ? claims.iss.replace(/\/+$/, "") : "";
    const nowSec = Math.floor(Date.now() / 1000);
    const expOk = typeof claims.exp !== "number" || claims.exp > nowSec;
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
