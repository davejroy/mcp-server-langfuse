#!/usr/bin/env node
/**
 * Entrypoint for mcp-server-langfuse.
 *
 * Supports:
 * - `stdio` (default): Local subprocess transport for Claude Desktop, Claude Code,
 *   and Codex CLI.
 * - `http`: Streamable HTTP transport (`POST/GET/DELETE /mcp`, stateless by
 *   default) with Bearer or OAuth 2.1 (RFC 9728) authentication, DNS-rebinding
 *   protection, per-client rate limiting, `/health` (liveness) and `/ready`
 *   (readiness) probes. See src/http-server.ts.
 *
 * Also: `--version`, and `verify-audit <file>` to check an audit log offline.
 *
 * Crash guardrails: process-level uncaughtException / unhandledRejection
 * handlers, graceful SIGTERM/SIGINT drain with a hard deadline.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { GrantedAccess } from "./auth.js";
import { checkHttpExposure, loadConfig, type ServerConfig } from "./config.js";
import { GovernanceAuditLogger, HitlApprovalManager, verifyAuditLogFile } from "./governance.js";
import { configureGuardrails, describeForLog, installProcessGuards } from "./guardrails.js";
import { createHttpApp } from "./http-server.js";
import { configureOutbound } from "./net.js";
import { LangfuseProjectRegistry } from "./langfuse-client.js";
import { redactSecrets } from "./security.js";
import {
  createLangfuseMcpServer,
  SERVER_NAME,
  SERVER_VERSION,
} from "./server.js";
import { SelfTracer } from "./telemetry.js";

type Stopper = () => Promise<void>;

async function startStdio(
  build: (access?: GrantedAccess) => ReturnType<typeof createLangfuseMcpServer>,
  registry: LangfuseProjectRegistry,
  config: ServerConfig,
  onClientGone: () => void
): Promise<Stopper> {
  const server = build();
  // When the client closes stdin (or the transport fails) shut down cleanly.
  server.server.onclose = onClientGone;
  process.stdout.on("error", () => onClientGone());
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
  build: (access?: GrantedAccess) => ReturnType<typeof createLangfuseMcpServer>,
  registry: LangfuseProjectRegistry,
  config: ServerConfig
): Promise<Stopper> {
  const app = createHttpApp({
    config,
    registry,
    createMcpServer: build,
    serverName: SERVER_NAME,
    serverVersion: SERVER_VERSION,
  });
  const { port } = await app.listen();
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} listening on http://${config.httpHost}:${port}${config.httpPath} ` +
      `(health: /health, ready: /ready, sessions: ${config.httpSessionMode}, rateLimit: ${config.rateLimitRpm} rpm, ` +
      `auth: ${config.authToken ? "bearer" : config.oauthIssuer ? "oauth" : "NONE"}, readOnly: ${config.readOnly})`
  );
  return () => app.drain(Math.max(0, config.shutdownTimeoutMs - 1000));
}

/** `verify-audit <file>`: checks an audit log offline. Exit 0 valid, 1 broken, 2 usage. */
function runVerifyAudit(path: string | undefined): never {
  if (!path) {
    console.error("usage: mcp-server-langfuse verify-audit <audit-log.jsonl>");
    process.exit(2);
  }
  const hmacKey = process.env.MCP_AUDIT_HMAC_KEY?.trim() || undefined;
  const result = verifyAuditLogFile(path, { hmacKey });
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
  const exposureError = checkHttpExposure(config);
  if (exposureError) {
    console.error(`[${SERVER_NAME}] ${exposureError}`);
    process.exit(1);
  }
  if (config.transport === "http" && config.allowUnauthenticated && !config.authToken && !config.oauthIssuer) {
    console.error(
      `[${SERVER_NAME}] WARNING: serving HTTP on ${config.httpHost} WITHOUT authentication (MCP_ALLOW_UNAUTHENTICATED=true).`
    );
  }

  configureGuardrails({
    upstreamTimeoutMs: config.upstreamTimeoutMs,
    maxUpstreamResponseBytes: config.maxUpstreamResponseBytes,
    maxConcurrentUpstream: config.maxUpstreamConcurrency,
  });

  configureOutbound(config.outboundAllowedHosts);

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
    config.auditWebhookUrl,
    config.auditHmacKey
  );
  // Dedicated approval key (never derived from MCP_AUTH_TOKEN). Without one,
  // a random per-process key is used and no out-of-band token can verify.
  const approvals = new HitlApprovalManager(config.approvalSecret);
  const build = (grantedAccess?: GrantedAccess) =>
    createLangfuseMcpServer(registry, config, tracer, auditLogger, approvals, { grantedAccess });

  let stopTransport: Stopper = async () => {};
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[${SERVER_NAME}] ${reason}: shutting down (deadline ${config.shutdownTimeoutMs} ms)...`);
    const force = setTimeout(() => {
      console.error(`[${SERVER_NAME}] Shutdown deadline exceeded; forcing exit.`);
      process.exit(exitCode || 1);
    }, config.shutdownTimeoutMs);
    force.unref();
    try {
      await stopTransport();
      await auditLogger.flush();
    } catch (err) {
      console.error(`[${SERVER_NAME}] Shutdown error: ${describeForLog(err)}`);
    } finally {
      clearTimeout(force);
      process.exit(exitCode);
    }
  };

  installProcessGuards({
    shutdownDeadlineMs: config.shutdownTimeoutMs,
    onFatal: async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await stopTransport();
      await auditLogger.flush();
    },
    log: (m) => console.error(`[${SERVER_NAME}] ${m}`),
  });

  process.on("SIGINT", () => void shutdown("Received SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("Received SIGTERM", 0));

  stopTransport =
    config.transport === "http"
      ? await startHttp(build, registry, config)
      : await startStdio(build, registry, config, () => void shutdown("Client disconnected", 0));
}

main().catch((error) => {
  // Config errors may echo env values; redact before logging.
  console.error(`[${SERVER_NAME}] Fatal startup error: ${redactSecrets(describeForLog(error))}`);
  process.exit(1);
});
