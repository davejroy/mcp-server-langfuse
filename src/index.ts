#!/usr/bin/env node
/**
 * Entrypoint for mcp-server-langfuse.
 *
 * Supports:
 * - `stdio` (default): Local subprocess transport for Claude Desktop, Claude Code,
 *   and Codex CLI.
 * - `http`: Stateless Streamable HTTP transport (`POST/GET/DELETE /mcp`) with
 *   Bearer or OAuth 2.1 (RFC 9728 Protected Resource Metadata) authentication,
 *   per-client token-bucket rate limiting, and `/health` probe.
 */

import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
  verifyHttpAuth,
} from "./auth.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { GovernanceAuditLogger, HitlApprovalManager } from "./governance.js";
import { LangfuseProjectRegistry } from "./langfuse-client.js";
import { TokenBucketRateLimiter } from "./resilience.js";
import {
  createLangfuseMcpServer,
  SERVER_NAME,
  SERVER_VERSION,
} from "./server.js";
import { SelfTracer } from "./telemetry.js";

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const MAX_BYTES = 2 * 1024 * 1024;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BYTES) {
      throw new Error("Request body exceeds 2 MB limit.");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function startStdio(
  registry: LangfuseProjectRegistry,
  config: ServerConfig,
  tracer: SelfTracer,
  auditLogger: GovernanceAuditLogger,
  approvals: HitlApprovalManager
): Promise<() => Promise<void>> {
  const server = createLangfuseMcpServer(registry, config, tracer, auditLogger, approvals);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} running on stdio (projects: ${registry.listProfiles().map((p) => p.name).join(", ")}, readOnly: ${config.readOnly}, selfTrace: ${config.selfTrace})`
  );
  return async () => {
    await server.close();
  };
}

async function startHttp(
  registry: LangfuseProjectRegistry,
  config: ServerConfig,
  tracer: SelfTracer,
  auditLogger: GovernanceAuditLogger,
  approvals: HitlApprovalManager
): Promise<() => Promise<void>> {
  const rateLimiter = new TokenBucketRateLimiter(config.rateLimitRpm);
  const authConfig = {
    authToken: config.authToken,
    oauthIssuer: config.oauthIssuer,
    oauthJwksUri: config.oauthJwksUri,
    oauthAudience: config.oauthAudience,
    publicUrl: config.publicUrl,
    httpPath: config.httpPath,
    trustProxyJwt: config.trustProxyJwt,
  };

  const httpServer = http.createServer(async (req, res) => {
    if (config.corsOrigin) { res.setHeader("Access-Control-Allow-Origin", config.corsOrigin); }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id"
    );

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const requestUrl = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`
    );

    if (requestUrl.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          server: SERVER_NAME,
          version: SERVER_VERSION,
          transport: "streamable-http",
          mcpPath: config.httpPath,
          readOnly: config.readOnly,
          apiVersion: config.apiVersion,
          projects: registry.listProfiles(),
        })
      );
      return;
    }

    // RFC 9728 OAuth 2.1 Protected Resource Metadata for ChatGPT / Codex remote MCP
    if (
      requestUrl.pathname === "/.well-known/oauth-protected-resource" &&
      req.method === "GET"
    ) {
      const metadata = buildProtectedResourceMetadata(authConfig);
      if (!metadata) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "OAuth 2.1 issuer not configured" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(metadata));
      return;
    }

    if (requestUrl.pathname !== config.httpPath) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const auth = await verifyHttpAuth(req, authConfig);
    if (!auth.authorized) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": buildWwwAuthenticateHeader(authConfig),
      });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const limitDecision = rateLimiter.consume(auth.clientKey);
    res.setHeader("X-RateLimit-Remaining", String(limitDecision.remaining));
    if (!limitDecision.allowed) {
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": String(limitDecision.retryAfterSeconds),
      });
      res.end(
        JSON.stringify({
          error: "Too Many Requests",
          retryAfterSeconds: limitDecision.retryAfterSeconds,
        })
      );
      return;
    }

    const mcpServer = createLangfuseMcpServer(registry, config, tracer, auditLogger, approvals);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      allowedHosts: config.allowedHosts.length > 0 ? config.allowedHosts : undefined,
      allowedOrigins: config.allowedOrigins.length > 0 ? config.allowedOrigins : undefined,
      enableDnsRebindingProtection:
        config.allowedHosts.length > 0 || config.allowedOrigins.length > 0,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      const parsedBody =
        req.method === "POST" ? await readJsonBody(req) : undefined;
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      console.error(`[${SERVER_NAME}] HTTP request error:`, error);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message:
                error instanceof Error ? error.message : "Internal server error",
            },
            id: null,
          })
        );
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(config.httpPort, config.httpHost, () => resolve());
  });

  const authMode = config.authToken
    ? "bearer"
    : config.oauthIssuer
      ? "oauth"
      : "NONE (unauthenticated)";
  const hostGuard =
    config.allowedHosts.length > 0 || config.allowedOrigins.length > 0
      ? `hosts=[${config.allowedHosts.join(",")}] origins=[${config.allowedOrigins.join(",")}]`
      : "off (set MCP_ALLOWED_HOSTS)";
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} listening on http://${config.httpHost}:${config.httpPort}${config.httpPath} (health: /health, auth: ${authMode}, dnsRebindingGuard: ${hostGuard}, rateLimit: ${config.rateLimitRpm} rpm, readOnly: ${config.readOnly})`
  );

  return async () => {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    });
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const registry = new LangfuseProjectRegistry(config);
  const tracer = new SelfTracer({
    enabled: config.selfTrace,
    baseUrl: config.langfuseBaseUrl,
    publicKey: config.langfusePublicKey,
    secretKey: config.langfuseSecretKey,
    serviceName: SERVER_NAME,
    serviceVersion: SERVER_VERSION,
    transport: config.transport,
  });

  const auditLogger = new GovernanceAuditLogger(
    config.auditLogPath,
    config.auditWebhookUrl
  );
  const approvals = new HitlApprovalManager(config.hitlSecret ?? config.authToken);

  const stopTransport =
    config.transport === "http"
      ? await startHttp(registry, config, tracer, auditLogger, approvals)
      : await startStdio(registry, config, tracer, auditLogger, approvals);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[${SERVER_NAME}] Received ${signal}, shutting down cleanly...`);
    try {
      await stopTransport();
      await registry.shutdownAll();
    } catch (err) {
      console.error(`[${SERVER_NAME}] Shutdown error:`, err);
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(`[${SERVER_NAME}] Fatal startup error:`, error);
  process.exit(1);
});
