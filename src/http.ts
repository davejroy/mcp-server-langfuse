/**
 * Streamable HTTP transport with stateful MCP sessions.
 *
 * Sessions are needed so the server can ask the client for human approval
 * (MCP elicitation) in the middle of a tool call. Each session is bound to the
 * authenticated caller that created it: a request that presents another
 * caller's session id is refused. Idle sessions are closed and the number of
 * live sessions is capped.
 */

import { randomUUID } from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  verifyHttpAuth,
  type GrantedAccess,
  type HttpAuthConfig,
} from "./auth.js";
import type { ServerConfig } from "./config.js";
import type { GovernanceAuditLogger } from "./governance.js";
import type { LangfuseProjectRegistry } from "./langfuse-client.js";
import { TokenBucketRateLimiter } from "./resilience.js";
import { createLangfuseMcpServer } from "./server.js";
import type { SelfTracer } from "./telemetry.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  clientKey: string;
  access: GrantedAccess;
  lastSeenMs: number;
}

export interface HttpApp {
  server: http.Server;
  sessionCount(): number;
  /** Closes idle sessions now (also runs on a timer). */
  sweepIdleSessions(nowMs?: number): Promise<number>;
  close(): Promise<void>;
}

export interface HttpAppDeps {
  registry: LangfuseProjectRegistry;
  config: ServerConfig;
  tracer: SelfTracer;
  auditLogger: GovernanceAuditLogger;
}

class BodyTooLargeError extends Error {}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) throw new BodyTooLargeError("Request body exceeds 2 MB limit.");
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function jsonRpcError(res: http.ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

export function authConfigFrom(config: ServerConfig): HttpAuthConfig {
  return {
    authToken: config.authToken,
    oauthIssuer: config.oauthIssuer,
    oauthJwksUri: config.oauthJwksUri,
    oauthAudience: config.oauthAudience,
    publicUrl: config.publicUrl,
    httpPath: config.httpPath,
    trustProxyJwt: config.trustProxyJwt,
    allowedAlgs: config.oauthAllowedAlgs,
    requireScopes: config.oauthRequireScopes,
    trustedProxies: config.trustedProxies,
  };
}

export function createHttpApp(deps: HttpAppDeps): HttpApp {
  const { registry, config, tracer, auditLogger } = deps;
  const rateLimiter = new TokenBucketRateLimiter(config.rateLimitRpm);
  const authConfig = authConfigFrom(config);
  const sessions = new Map<string, Session>();
  const guardOn = config.allowedHosts.length > 0 || config.allowedOrigins.length > 0;

  const closeSession = async (id: string): Promise<void> => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    await s.transport.close().catch(() => undefined);
    await s.server.close().catch(() => undefined);
  };

  const sweepIdleSessions = async (nowMs = Date.now()): Promise<number> => {
    const stale = [...sessions.entries()]
      .filter(([, s]) => nowMs - s.lastSeenMs >= config.httpSessionIdleMs)
      .map(([id]) => id);
    await Promise.all(stale.map(closeSession));
    return stale.length;
  };

  const sweeper = setInterval(
    () => void sweepIdleSessions(),
    Math.min(60_000, Math.max(1_000, Math.floor(config.httpSessionIdleMs / 2)))
  );
  sweeper.unref();

  const server = http.createServer(async (req, res) => {
    if (config.corsOrigin) res.setHeader("Access-Control-Allow-Origin", config.corsOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const requestUrl = new URL(req.url ?? "/", "http://localhost");

    if (requestUrl.pathname === "/health" && req.method === "GET") {
      // Liveness only: no project names, hosts or settings.
      sendJson(res, 200, { status: "ok", server: SERVER_NAME, version: SERVER_VERSION });
      return;
    }

    // RFC 9728 OAuth 2.1 Protected Resource Metadata.
    if (requestUrl.pathname === "/.well-known/oauth-protected-resource" && req.method === "GET") {
      const metadata = buildProtectedResourceMetadata(authConfig);
      if (!metadata) {
        sendJson(res, 404, { error: "OAuth 2.1 issuer not configured" });
        return;
      }
      sendJson(res, 200, metadata);
      return;
    }

    if (requestUrl.pathname !== config.httpPath) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    // DNS-rebinding guard, checked before anything else touches the request.
    if (guardOn) {
      const host = req.headers.host;
      const origin = req.headers.origin;
      if (config.allowedHosts.length > 0 && (!host || !config.allowedHosts.includes(host))) {
        jsonRpcError(res, 403, -32000, "Invalid Host header");
        return;
      }
      if (config.allowedOrigins.length > 0 && origin && !config.allowedOrigins.includes(origin)) {
        jsonRpcError(res, 403, -32000, "Invalid Origin header");
        return;
      }
    }

    const auth = await verifyHttpAuth(req, authConfig);
    if (!auth.authorized || !auth.access) {
      sendJson(res, 401, { error: "Unauthorized" }, {
        "WWW-Authenticate": buildWwwAuthenticateHeader(authConfig),
      });
      return;
    }

    const limit = rateLimiter.consume(auth.clientKey);
    res.setHeader("X-RateLimit-Remaining", String(limit.remaining));
    if (!limit.allowed) {
      sendJson(
        res,
        429,
        { error: "Too Many Requests", retryAfterSeconds: limit.retryAfterSeconds },
        { "Retry-After": String(limit.retryAfterSeconds) }
      );
      return;
    }

    try {
      const body = req.method === "POST" ? await readJsonBody(req) : undefined;
      const headerId = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(headerId) ? headerId[0] : headerId;

      if (sessionId) {
        const session = sessions.get(sessionId);
        // Same answer for "unknown" and "someone else's", so ids cannot be probed.
        if (!session || session.clientKey !== auth.clientKey) {
          jsonRpcError(res, 404, -32001, "Session not found");
          return;
        }
        if (session.access === "write" && auth.access !== "write") {
          jsonRpcError(res, 403, -32003, "Credentials no longer grant write access; start a new session.");
          return;
        }
        session.lastSeenMs = Date.now();
        await session.transport.handleRequest(req, res, body);
        return;
      }

      if (req.method !== "POST" || !isInitializeRequest(body)) {
        jsonRpcError(res, 400, -32000, "No session: send an initialize request first.");
        return;
      }

      if (sessions.size >= config.httpMaxSessions) {
        await sweepIdleSessions();
        if (sessions.size >= config.httpMaxSessions) {
          jsonRpcError(res, 503, -32000, "Too many open MCP sessions; try again later.");
          return;
        }
      }

      const mcpServer = createLangfuseMcpServer(registry, config, tracer, auditLogger, {
        grantedAccess: auth.access,
      });
      const clientKey = auth.clientKey;
      const access = auth.access;
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server: mcpServer, clientKey, access, lastSeenMs: Date.now() });
        },
        onsessionclosed: (id) => {
          void closeSession(id);
        },
        allowedHosts: config.allowedHosts.length > 0 ? config.allowedHosts : undefined,
        allowedOrigins: config.allowedOrigins.length > 0 ? config.allowedOrigins : undefined,
        enableDnsRebindingProtection: guardOn,
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id) sessions.delete(id);
      };

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) {
        // Initialization was rejected (bad Host header, bad protocol version...).
        await transport.close().catch(() => undefined);
        await mcpServer.close().catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        jsonRpcError(res, 413, -32000, error.message);
        return;
      }
      if (error instanceof SyntaxError) {
        jsonRpcError(res, 400, -32700, "Parse error: body is not valid JSON.");
        return;
      }
      console.error(`[${SERVER_NAME}] HTTP request error:`, error);
      jsonRpcError(res, 500, -32603, "Internal server error");
    }
  });

  return {
    server,
    sessionCount: () => sessions.size,
    sweepIdleSessions,
    close: async () => {
      clearInterval(sweeper);
      await Promise.all([...sessions.keys()].map(closeSession));
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
      });
    },
  };
}
