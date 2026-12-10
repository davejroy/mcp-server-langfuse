#!/usr/bin/env node
/**
 * Entrypoint for mcp-server-langfuse.
 *
 * Supports two MCP transports:
 * - `stdio` (default): Local subprocess transport for Claude Desktop, Claude Code,
 *   and Codex CLI.
 * - `http`: Stateless Streamable HTTP transport (`POST/GET/DELETE /mcp`) with
 *   optional Bearer token authentication and a `/health` endpoint for ChatGPT
 *   Custom MCP Servers, remote Codex, remote Claude Code, and Docker deployments.
 */

import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Langfuse } from "langfuse";
import { loadConfig, type ServerConfig } from "./config.js";
import {
  createLangfuseMcpServer,
  SERVER_NAME,
  SERVER_VERSION,
} from "./server.js";

/**
 * Validates optional Bearer token authentication on HTTP requests.
 */
function isAuthorized(
  req: http.IncomingMessage,
  authToken?: string
): boolean {
  if (!authToken) return true;
  const header = req.headers.authorization;
  if (!header) return false;
  const [scheme, token] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token === authToken;
}

/**
 * Reads and parses a JSON HTTP request body with a 2 MB safety cap.
 */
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

/**
 * Starts the MCP server over stdio for local desktop/CLI clients.
 */
async function startStdio(
  langfuse: Langfuse,
  config: ServerConfig
): Promise<() => Promise<void>> {
  const server = createLangfuseMcpServer(langfuse, config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} running on stdio (Langfuse: ${config.langfuseBaseUrl}, default label: ${config.defaultPromptLabel})`
  );
  return async () => {
    await server.close();
  };
}

/**
 * Starts the MCP server over Streamable HTTP for ChatGPT, Codex, and Claude Code.
 */
async function startHttp(
  langfuse: Langfuse,
  config: ServerConfig
): Promise<() => Promise<void>> {
  const httpServer = http.createServer(async (req, res) => {
    // Minimal CORS headers for browser-based MCP inspectors and remote clients
    res.setHeader("Access-Control-Allow-Origin", "*");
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

    const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // Unauthenticated health probe for Docker / Cloudflare Tunnel / Tailscale
    if (requestUrl.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          server: SERVER_NAME,
          version: SERVER_VERSION,
          transport: "streamable-http",
          mcpPath: config.httpPath,
        })
      );
      return;
    }

    if (requestUrl.pathname !== config.httpPath) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    if (!isAuthorized(req, config.authToken)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="mcp-server-langfuse"',
      });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    // Stateless per-request transport isolates concurrent remote clients
    const mcpServer = createLangfuseMcpServer(langfuse, config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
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

  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} listening on http://${config.httpHost}:${config.httpPort}${config.httpPath} (health: /health, auth: ${config.authToken ? "Bearer" : "none"})`
  );

  return async () => {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    });
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const langfuse = new Langfuse({
    publicKey: config.langfusePublicKey,
    secretKey: config.langfuseSecretKey,
    baseUrl: config.langfuseBaseUrl,
  });

  const stopTransport =
    config.transport === "http"
      ? await startHttp(langfuse, config)
      : await startStdio(langfuse, config);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[${SERVER_NAME}] Received ${signal}, shutting down cleanly...`);
    try {
      await stopTransport();
      await langfuse.shutdownAsync();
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
