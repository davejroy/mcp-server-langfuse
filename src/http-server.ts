/**
 * Hardened Streamable HTTP front end for the MCP server.
 *
 * Request pipeline (every step answers with a JSON error and never throws):
 *   security headers -> drain check -> Host / Origin validation (DNS-rebinding
 *   protection) -> CORS preflight -> /health, /ready, /.well-known ->
 *   method check -> auth (bearer, constant time / OAuth JWKS) -> per-client
 *   rate limit -> in-flight cap -> bounded JSON body (size, content type,
 *   depth / prototype-pollution keys, batch length) -> MCP transport.
 *
 * Sessions: "stateless" (default) builds a fresh McpServer + transport per
 * request, so no state is shared between clients. "stateful" keeps
 * Mcp-Session-Id sessions in a bounded, idle-evicting SessionManager, each
 * bound to the principal and access level that created it. In-chat approval
 * prompts need a stateful session; stateless callers use approval tokens.
 */

import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  verifyHttpAuth,
  type GrantedAccess,
  type HttpAuthConfig,
} from "./auth.js";
import { isLoopbackHost, type ServerConfig } from "./config.js";
import { assertSafeJsonValue, describeForLog, UnsafeInputError } from "./guardrails.js";
import type { LangfuseProjectRegistry } from "./langfuse-client.js";
import { TokenBucketRateLimiter } from "./resilience.js";
import { SessionManager } from "./sessions.js";

/**
 * Max JSON-RPC messages in one batch. Batching was removed from the MCP spec
 * in 2025-06-18; a small cap keeps older clients working while each message
 * is also charged against the caller's rate-limit bucket.
 */
export const MAX_BATCH_SIZE = 20;

/**
 * True for exactly `application/json` (parameters such as charset allowed).
 * Rejects CORS-safelisted tricks like `text/plain; charset=application/json`.
 */
export function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const type = header.split(";")[0]?.trim().toLowerCase();
  return type === "application/json";
}

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "()",
};

export interface HttpAppDeps {
  config: ServerConfig;
  registry: Pick<LangfuseProjectRegistry, "listProfiles" | "anyCircuitOpen">;
  /** Builds a fresh McpServer exposing only what `access` permits. */
  createMcpServer: (access: GrantedAccess) => McpServer;
  serverName: string;
  serverVersion: string;
  log?: (message: string) => void;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  close(): Promise<void>;
}

export interface HttpApp {
  server: http.Server;
  sessions: SessionManager<SessionEntry>;
  rateLimiter: TokenBucketRateLimiter;
  /** Currently processed POST requests. */
  inflight(): number;
  listen(): Promise<{ port: number }>;
  /** Stops accepting, waits for in-flight requests up to `deadlineMs`, closes. */
  drain(deadlineMs: number): Promise<void>;
}

/** Strips the port from a Host header value (handles [IPv6]:port). */
export function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    return end > 0 ? h.slice(1, end) : h;
  }
  const colon = h.lastIndexOf(":");
  return colon > -1 && h.indexOf(":") === colon ? h.slice(0, colon) : h;
}

/**
 * Host header policy (DNS-rebinding protection):
 * - MCP_ALLOWED_HOSTS set: the Host (with or without port) must be listed;
 * - otherwise, loopback bind: the Host must be a loopback name/address;
 * - otherwise (e.g. 0.0.0.0 in a container behind a proxy): any Host, since
 *   authentication is mandatory on non-loopback binds.
 */
export function isHostAllowed(
  hostHeader: string | undefined,
  config: Pick<ServerConfig, "allowedHosts" | "httpHost">
): boolean {
  if (!hostHeader) return false;
  const full = hostHeader.trim().toLowerCase();
  const name = hostnameOf(full);
  if (config.allowedHosts.length > 0) {
    return config.allowedHosts.includes(full) || config.allowedHosts.includes(name);
  }
  if (isLoopbackHost(config.httpHost)) return isLoopbackHost(name);
  return true;
}

/**
 * Origin policy: requests without an Origin (CLI / server-side MCP clients)
 * pass. Browser requests must come from an allowlisted origin, or from a
 * loopback origin when the server itself is bound to loopback.
 */
export function isOriginAllowed(
  origin: string | undefined,
  config: Pick<ServerConfig, "allowedOrigins" | "httpHost">
): boolean {
  if (origin === undefined) return true;
  if (config.allowedOrigins.includes(origin)) return true;
  if (isLoopbackHost(config.httpHost)) {
    try {
      const u = new URL(origin);
      return (u.protocol === "http:" || u.protocol === "https:") && isLoopbackHost(u.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly rpcCode = -32600
  ) {
    super(message);
  }
}

/** Reads and parses a JSON body with a hard byte cap. */
export async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<unknown> {
  const declared = Number(req.headers["content-length"] ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, `Request body exceeds ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }
  if (total === 0) throw new HttpError(400, "Empty request body.", -32700);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Parse error: invalid JSON.", -32700);
  }
  try {
    assertSafeJsonValue(parsed, { maxDepth: 32, maxKeys: 10_000, maxArrayLength: 5_000 });
  } catch (err) {
    throw new HttpError(400, err instanceof UnsafeInputError ? err.message : "Invalid input.");
  }
  if (Array.isArray(parsed) && parsed.length > MAX_BATCH_SIZE) {
    throw new HttpError(400, `Batch must not exceed ${MAX_BATCH_SIZE} messages.`);
  }
  return parsed;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(status: number, code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

export function createHttpApp(deps: HttpAppDeps): HttpApp {
  const { config, registry } = deps;
  const log = deps.log ?? ((m: string) => console.error(m));
  const rateLimiter = new TokenBucketRateLimiter(config.rateLimitRpm);
  const sessions = new SessionManager<SessionEntry>(
    config.httpMaxSessions,
    config.httpSessionIdleMs
  );
  const authConfig: HttpAuthConfig = {
    authToken: config.authToken,
    oauthIssuer: config.oauthIssuer,
    oauthJwksUri: config.oauthJwksUri,
    oauthAudience: config.oauthAudience,
    publicUrl: config.publicUrl,
    httpPath: config.httpPath,
    trustProxyJwt: config.trustProxyJwt,
    trustProxy: config.trustProxy,
    trustedProxies: config.trustedProxies,
    allowedAlgs: config.oauthAllowedAlgs,
    requireScopes: config.oauthRequireScopes,
  };
  const hsts = config.publicUrl?.startsWith("https://")
    ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" }
    : {};
  const startedAt = Date.now();
  let inflight = 0;
  let draining = false;

  /**
   * Logs rejected-auth and rate-limit events (client key hashed, never the
   * credential). At most one line per event type per 10 s, with a count, so
   * a flood cannot fill the log.
   */
  const eventCounts = new Map<string, { n: number; last: number }>();
  function securityEvent(kind: "auth_rejected" | "rate_limited", clientKey: string): void {
    const now = Date.now();
    const e = eventCounts.get(kind) ?? { n: 0, last: 0 };
    e.n += 1;
    if (now - e.last >= 10_000) {
      const who = createHash("sha512").update(clientKey).digest("hex").slice(0, 16);
      log(`[${deps.serverName}] security_event=${kind} count=${e.n} last_client=${who}`);
      e.n = 0;
      e.last = now;
    }
    eventCounts.set(kind, e);
  }

  /** Reads the body and charges extra batch messages to the rate limiter. */
  async function readAndCharge(req: http.IncomingMessage, clientKey: string): Promise<unknown> {
    const body = await readJsonBody(req, config.httpMaxBodyBytes);
    if (Array.isArray(body)) {
      for (let i = 1; i < body.length; i++) {
        const d = rateLimiter.consume(clientKey);
        if (!d.allowed) {
          throw new HttpError(429, "Too Many Requests (batch exceeds remaining rate limit).");
        }
      }
    }
    return body;
  }

  async function handleMcp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    clientKey: string,
    access: GrantedAccess
  ): Promise<void> {
    // A session belongs to a caller at one access level. A read token that
    // presents a write session gets 404 and has to initialize its own.
    const sessionOwner = `${access}|${clientKey}`;
    // Expose a hashed principal to tool handlers (audit actor). The SDK
    // forwards `req.auth` as `extra.authInfo`; the real token is never put here.
    (req as http.IncomingMessage & { auth?: unknown }).auth = {
      token: "",
      clientId: createHash("sha512").update(clientKey).digest("hex").slice(0, 32),
      scopes: [],
    };
    const method = req.method ?? "";
    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionHeader === "string" ? sessionHeader : undefined;

    if (config.httpSessionMode === "stateless") {
      if (method !== "POST") {
        // GET would open a never-ending standalone SSE stream per request and
        // DELETE has no session to end: both are meaningless when stateless.
        sendJson(res, 405, rpcError(405, -32000, "Method not allowed in stateless mode."), {
          Allow: "POST",
        });
        return;
      }
      const body = await readAndCharge(req, clientKey);
      const mcpServer = deps.createMcpServer(access);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        maxRequestBodySize: config.httpMaxBodyBytes,
      });
      res.on("close", () => {
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      });
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    // ---- stateful mode ----
    if (sessionId) {
      if (sessionId.length > 256) {
        sendJson(res, 400, rpcError(400, -32600, "Invalid session id."));
        return;
      }
      const entry = sessions.get(sessionId, sessionOwner);
      if (entry === undefined || entry === "forbidden") {
        sendJson(res, 404, rpcError(404, -32001, "Session not found."));
        return;
      }
      const body = method === "POST" ? await readAndCharge(req, clientKey) : undefined;
      await entry.transport.handleRequest(req, res, body);
      return;
    }

    if (method !== "POST") {
      sendJson(res, 400, rpcError(400, -32000, "Mcp-Session-Id header required."));
      return;
    }
    const body = await readAndCharge(req, clientKey);
    const isInit = Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body);
    if (!isInit) {
      sendJson(res, 400, rpcError(400, -32000, "No valid session: send initialize first."));
      return;
    }
    if (!sessions.tryReserve()) {
      sendJson(res, 503, rpcError(503, -32000, "Too many active sessions; retry later."), {
        "Retry-After": "5",
      });
      return;
    }
    let reserved = true;
    try {
      const mcpServer = deps.createMcpServer(access);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        maxRequestBodySize: config.httpMaxBodyBytes,
        onsessioninitialized: (id) => {
          reserved = false;
          sessions.add(id, sessionOwner, {
            transport,
            server: mcpServer,
            close: async () => {
              await transport.close().catch(() => {});
              await mcpServer.close().catch(() => {});
            },
          });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.forget(transport.sessionId);
      };
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      if (reserved) sessions.release();
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...hsts })) res.setHeader(k, v);

    if (draining) {
      sendJson(res, 503, { error: "Server is shutting down" }, { Connection: "close", "Retry-After": "5" });
      return;
    }

    if (!isHostAllowed(req.headers.host, config)) {
      sendJson(res, 403, { error: "Forbidden: Host not allowed" });
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isOriginAllowed(origin, config)) {
      sendJson(res, 403, { error: "Forbidden: Origin not allowed" });
      return;
    }
    if (origin) {
      // Safe: `origin` reaches this line only after isOriginAllowed() matched
      // it against MCP_ALLOWED_ORIGINS (or loopback on a loopback bind); any
      // other Origin was rejected with 403 above. Never "*", never reflected
      // blindly, and credentials are not enabled.
      res.setHeader("Access-Control-Allow-Origin", origin); // nosemgrep: javascript.express.security.cors-misconfiguration.cors-misconfiguration
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID"
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0];

    if (pathname === "/health" && (req.method === "GET" || req.method === "HEAD")) {
      // Liveness: the event loop is responsive. Deliberately no upstream calls.
      sendJson(res, 200, {
        status: "ok",
        server: deps.serverName,
        version: deps.serverVersion,
        transport: "streamable-http",
        sessionMode: config.httpSessionMode,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      });
      return;
    }

    if (pathname === "/ready" && (req.method === "GET" || req.method === "HEAD")) {
      // Readiness: not draining and at least one upstream circuit not OPEN.
      // Unauthenticated, so it reports only counts (no project names / URLs).
      const profiles = registry.listProfiles();
      const open = profiles.filter((p) => p.circuitState === "OPEN").length;
      const allOpen = profiles.length > 0 && open === profiles.length;
      const saturated = inflight >= config.httpMaxInflight;
      const ready = !allOpen && !saturated;
      sendJson(res, ready ? 200 : 503, {
        status: ready ? "ready" : "not-ready",
        upstream: { projects: profiles.length, circuitsOpen: open },
        saturated,
      });
      return;
    }

    if (pathname === "/.well-known/oauth-protected-resource" && req.method === "GET") {
      const metadata = buildProtectedResourceMetadata(authConfig);
      if (!metadata) {
        sendJson(res, 404, { error: "OAuth 2.1 issuer not configured" });
        return;
      }
      sendJson(res, 200, metadata);
      return;
    }

    if (pathname !== config.httpPath) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      sendJson(res, 405, { error: "Method not allowed" }, { Allow: "GET, POST, DELETE, OPTIONS" });
      return;
    }

    const auth = await verifyHttpAuth(req, authConfig);
    if (!auth.authorized) {
      securityEvent("auth_rejected", auth.clientKey);
      // Failed attempts are rate-limited too (slows token guessing).
      const d = rateLimiter.consume(`unauth:${auth.clientKey}`);
      if (!d.allowed) {
        sendJson(res, 429, { error: "Too Many Requests" }, { "Retry-After": String(d.retryAfterSeconds) });
        return;
      }
      const forbidden = auth.insufficientScope === true;
      sendJson(
        res,
        forbidden ? 403 : 401,
        { error: forbidden ? "Forbidden: token needs the mcp:read or mcp:write scope" : "Unauthorized" },
        { "WWW-Authenticate": buildWwwAuthenticateHeader(authConfig, forbidden) }
      );
      return;
    }

    const decision = rateLimiter.consume(auth.clientKey);
    res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
    if (!decision.allowed) {
      securityEvent("rate_limited", auth.clientKey);
      sendJson(
        res,
        429,
        { error: "Too Many Requests", retryAfterSeconds: decision.retryAfterSeconds },
        { "Retry-After": String(decision.retryAfterSeconds) }
      );
      return;
    }

    if (req.method === "POST" && !isJsonContentType(req.headers["content-type"])) {
      sendJson(res, 415, rpcError(415, -32000, "Content-Type must be application/json."));
      return;
    }

    const counted = req.method === "POST";
    if (counted) {
      if (inflight >= config.httpMaxInflight) {
        sendJson(res, 503, rpcError(503, -32000, "Server busy; retry later."), { "Retry-After": "1" });
        return;
      }
      inflight += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          inflight -= 1;
        }
      };
      res.on("close", release);
      res.on("finish", release);
    }

    await handleMcp(req, res, auth.clientKey, auth.access ?? "read");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) {
        sendJson(res, error.status, rpcError(error.status, error.rpcCode, error.message), {
          Connection: "close",
        });
        if (error.status === 413) req.resume();
        return;
      }
      log(`[${deps.serverName}] HTTP request error: ${describeForLog(error)}`);
      // Never reflect internal error details to the client.
      sendJson(res, 500, rpcError(500, -32603, "Internal server error"));
    });
  });

  // Slowloris / resource-exhaustion limits.
  server.headersTimeout = Math.min(config.httpHeadersTimeoutMs, config.httpRequestTimeoutMs);
  server.requestTimeout = config.httpRequestTimeoutMs;
  server.keepAliveTimeout = config.httpKeepAliveTimeoutMs;
  server.maxHeadersCount = 100;
  // Hard cap on open sockets (idle keep-alive + SSE + in-flight).
  server.maxConnections = Math.max(64, config.httpMaxInflight * 4);
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });

  const sweepTimer = setInterval(
    () => sessions.sweep(),
    Math.min(60_000, Math.max(1_000, Math.floor(config.httpSessionIdleMs / 2)))
  );
  sweepTimer.unref();
  server.on("close", () => clearInterval(sweepTimer));

  return {
    server,
    sessions,
    rateLimiter,
    inflight: () => inflight,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.httpPort, config.httpHost, () => {
          server.off("error", reject);
          const addr = server.address();
          resolve({ port: typeof addr === "object" && addr ? addr.port : config.httpPort });
        });
      }),
    drain: async (deadlineMs: number) => {
      draining = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const deadline = Date.now() + deadlineMs;
      while (inflight > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await sessions.closeAll();
      server.closeAllConnections();
      await Promise.race([closed, new Promise((r) => setTimeout(r, 1000))]);
    },
  };
}
