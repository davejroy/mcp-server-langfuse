#!/usr/bin/env node
/**
 * Entrypoint for mcp-server-langfuse.
 *
 * Supports:
 * - `stdio` (default): local subprocess transport for Claude Desktop, Claude
 *   Code and Codex CLI.
 * - `http`: stateful Streamable HTTP transport (`POST/GET/DELETE /mcp`) with
 *   Bearer or OAuth 2.1 (RFC 9728) authentication, sessions bound to the
 *   caller, per-client rate limiting and a `/health` liveness probe.
 *
 * Subcommand:
 * - `verify-audit <path>`: re-verify a governance audit log's SHA-512 chain
 *   offline and exit 0 (valid) or 1 (broken).
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { GovernanceAuditLogger, verifyAuditLogFile } from "./governance.js";
import { createHttpApp } from "./http.js";
import { LangfuseProjectRegistry } from "./langfuse-client.js";
import { configureOutbound } from "./net.js";
import { createLangfuseMcpServer } from "./server.js";
import { SelfTracer } from "./telemetry.js";
import { configureResults } from "./utils.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

async function startStdio(
  registry: LangfuseProjectRegistry,
  config: ServerConfig,
  tracer: SelfTracer,
  auditLogger: GovernanceAuditLogger
): Promise<() => Promise<void>> {
  const server = createLangfuseMcpServer(registry, config, tracer, auditLogger);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} running on stdio (projects: ${registry.listProfiles().map((p) => p.name).join(", ")}, readOnly: ${config.readOnly}, toolsets: ${[...config.toolsets].join(",")})`
  );
  return async () => {
    await server.close();
  };
}

async function startHttp(
  registry: LangfuseProjectRegistry,
  config: ServerConfig,
  tracer: SelfTracer,
  auditLogger: GovernanceAuditLogger
): Promise<() => Promise<void>> {
  const app = createHttpApp({ registry, config, tracer, auditLogger });
  await new Promise<void>((resolve) => {
    app.server.listen(config.httpPort, config.httpHost, () => resolve());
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
    `[${SERVER_NAME}] v${SERVER_VERSION} listening on http://${config.httpHost}:${config.httpPort}${config.httpPath} (health: /health, auth: ${authMode}, dnsRebindingGuard: ${hostGuard}, rateLimit: ${config.rateLimitRpm} rpm, sessions: max ${config.httpMaxSessions}, readOnly: ${config.readOnly})`
  );

  return () => app.close();
}

function runVerifyAudit(path: string | undefined): never {
  if (!path) {
    console.error("usage: mcp-server-langfuse verify-audit <audit-log.jsonl>");
    process.exit(2);
  }
  const result = verifyAuditLogFile(path);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.valid ? 0 : 1);
}

async function main(): Promise<void> {
  if (process.argv[2] === "verify-audit") runVerifyAudit(process.argv[3]);
  if (process.argv[2] === "--version" || process.argv[2] === "-v") {
    console.log(SERVER_VERSION);
    return;
  }

  const config = loadConfig();
  configureOutbound({ timeoutMs: config.httpTimeoutMs, allowedHosts: config.outboundAllowedHosts });
  configureResults({
    redact: config.redactSecrets,
    maxChars: config.maxResponseChars,
    structured: config.structuredOutput,
  });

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
  const auditLogger = new GovernanceAuditLogger(config.auditLogPath, config.auditWebhookUrl);

  const stopTransport =
    config.transport === "http"
      ? await startHttp(registry, config, tracer, auditLogger)
      : await startStdio(registry, config, tracer, auditLogger);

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
  console.error(`[${SERVER_NAME}] Fatal startup error:`, error instanceof Error ? error.message : error);
  process.exit(1);
});
