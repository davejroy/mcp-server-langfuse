/** Toolset: governance. */

import { stat } from "node:fs/promises";
import { z } from "zod";
import {
  analyzeAgentAnomalies,
  analyzeReasoningEfficiency,
  scanTextForPolicyViolations,
  verifyAuditLogFile,
} from "../governance.js";
import { outboundAllowlist } from "../net.js";
import { INPUT_LIMITS, timestamp } from "../schemas.js";
import { errorResult, okResult, resolveTimeRange } from "../utils.js";
import {
  buildDailyMetricsQuery,
  buildHandoffTimeline,
  dailyCostsFromMetricsV2,
  FIELDS,
  fetchObservationRows,
  fetchScores,
  fetchSession,
  normalizeObservation,
  type ObservationRow,
} from "../v4-read.js";
import { TRACE_LOOKBACK_HOURS, type ToolContext } from "./context.js";

/** Verification reads the whole file, so its size is bounded. */
const MAX_VERIFY_BYTES = 64 * 1024 * 1024;

export function registerGovernanceTools(t: ToolContext): void {
  const { registry, config, auditLogger, registerTool } = t;

  registerTool(
    "detect-agent-anomalies",
    "read",
    "Inspect observations for a trace or time window to detect runaway tool-call loops, step-over-step context blowups, and high error ratios.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      traceId: z.string().max(INPUT_LIMITS.id).optional().describe("Inspect only this trace. Omit to inspect the whole time window."),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24).describe("How many hours back to look (1-168)."),
      limit: z.coerce.number().int().min(1).max(100).default(100).describe("Maximum number of observations to inspect."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackHours);
        const res = await fetchObservationRows(
          registry,
          ctx,
          { range, traceId: args.traceId, fields: FIELDS.forensics },
          {
            maxRows: args.limit,
            fallback: async () => {
              const legacy = await ctx.api.observationsGetMany({
                fromStartTime: range.fromTimestamp,
                toStartTime: range.toTimestamp,
                traceId: args.traceId,
                limit: args.limit,
                page: 1,
              });
              return { data: legacy.data as unknown as ObservationRow[] };
            },
          }
        );
        const analysis = analyzeAgentAnomalies(res.data.map(normalizeObservation));
        return okResult({
          project: ctx.name,
          apiVersion: res.apiVersion,
          traceId: args.traceId ?? null,
          ...analysis,
        });
      } catch (error) {
        return errorResult("Failed to analyze agent anomalies", error);
      }
    }
  );

  registerTool(
    "analyze-reasoning-efficiency",
    "read",
    "Forensics on reasoning/thinking tokens vs. final output tokens across GENERATION observations to optimize latency and cost.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      traceId: z.string().max(INPUT_LIMITS.id).optional().describe("Analyze only this trace. Omit to analyze the whole time window."),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24).describe("How many hours back to look (1-168)."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackHours);
        const res = await fetchObservationRows(
          registry,
          ctx,
          { range, traceId: args.traceId, type: "GENERATION", fields: FIELDS.forensics },
          {
            maxRows: 500,
            pageSize: 500,
            fallback: async () => {
              const legacy = await ctx.api.observationsGetMany({
                fromStartTime: range.fromTimestamp,
                toStartTime: range.toTimestamp,
                traceId: args.traceId,
                type: "GENERATION",
                limit: 100,
                page: 1,
              });
              return { data: legacy.data as unknown as ObservationRow[] };
            },
          }
        );
        return okResult({
          project: ctx.name,
          apiVersion: res.apiVersion,
          generationsSampled: res.data.length,
          ...analyzeReasoningEfficiency(res.data.map(normalizeObservation)),
        });
      } catch (error) {
        return errorResult("Failed to analyze reasoning efficiency", error);
      }
    }
  );

  registerTool(
    "forecast-spend-burn-rate",
    "read",
    "Project 30-day LLM spend burn rate from recent daily metrics and flag anomalous daily cost spikes.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      lookbackDays: z.coerce.number().int().min(1).max(30).default(7).describe("How many days back to look (1-30)."),
      monthlyBudgetUsd: z.coerce.number().positive().optional().describe("Monthly budget in USD. The result says whether the forecast exceeds it."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackDays * 24);
        const daily = await registry.fetchV2WithFallback(
          ctx,
          `/api/public/v2/metrics?query=${encodeURIComponent(
            buildDailyMetricsQuery({ range, byModel: false, rowLimit: 1000 })
          )}`,
          () =>
            ctx.api.metricsDaily({
              fromTimestamp: range.fromTimestamp,
              toTimestamp: range.toTimestamp,
              limit: args.lookbackDays,
              page: 1,
            })
        );
        const costs =
          daily.apiVersion === "v1-fallback"
            ? ((daily.data as { data?: Array<{ totalCost?: number }> }).data ?? []).map((d) =>
                Number(d.totalCost ?? 0)
              )
            : dailyCostsFromMetricsV2(
                ((daily.data as unknown as { data?: Array<Record<string, unknown>> }).data ?? [])
              ).map((d) => d.cost);
        const totalCost = costs.reduce((a, b) => a + b, 0);
        // Divide by the window, not by the rows: a 7-day window touches 8 calendar
        // days on v4, and v3 leaves out days without traffic.
        const avgDaily = totalCost / args.lookbackDays;
        const projectedMonthly = Number((avgDaily * 30).toFixed(4));
        const maxDaily = costs.length > 0 ? Math.max(...costs) : 0;
        const spikeDetected = avgDaily > 0 && maxDaily > avgDaily * 2;
        const budgetAlert =
          args.monthlyBudgetUsd !== undefined && projectedMonthly > args.monthlyBudgetUsd;

        return okResult({
          project: ctx.name,
          apiVersion: daily.apiVersion,
          lookbackDays: args.lookbackDays,
          daysWithSpend: costs.filter((c) => c > 0).length,
          totalSpendUsd: Number(totalCost.toFixed(4)),
          avgDailySpendUsd: Number(avgDaily.toFixed(4)),
          projected30DaySpendUsd: projectedMonthly,
          peakDailySpendUsd: Number(maxDaily.toFixed(4)),
          spikeDetected,
          budgetAlert,
        });
      } catch (error) {
        return errorResult("Failed to forecast spend burn rate", error);
      }
    }
  );

  registerTool(
    "scan-traces-for-policy-violations",
    "read",
    "Scan recent traces for unredacted PII/secrets (SSN, credit card, private keys, API keys, emails) and report affected trace IDs.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24).describe("How many hours back to look (1-168)."),
      limit: z.coerce.number().int().min(1).max(50).default(20).describe("Maximum number of recent traces to scan."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackHours);
        // v4: scan input/output/statusMessage of every observation (not only the
        // trace root) of the most recent `limit` traces. v3: legacy trace I/O plus observations.
        const res = await fetchObservationRows(
          registry,
          ctx,
          { range, fields: FIELDS.scan },
          {
            maxRows: Math.max(args.limit * 25, 200),
            pageSize: 200,
            fallback: async () => {
              const legacy = await ctx.api.traceList({
                fromTimestamp: range.fromTimestamp,
                toTimestamp: range.toTimestamp,
                limit: args.limit,
                page: 1,
              });
              const rows = legacy.data.map((t) => ({
                id: t.id,
                traceId: t.id,
                name: t.name,
                input: t.input,
                output: t.output,
              })) as unknown as ObservationRow[];
              const wanted = new Set(rows.map((r) => r.traceId));
              const maxPages = Math.min(Math.ceil((args.limit * 25) / 100), 5);
              for (let page = 1; page <= maxPages; page++) {
                const { data } = await ctx.api.observationsGetMany({
                  fromStartTime: range.fromTimestamp,
                  toStartTime: range.toTimestamp,
                  limit: 100,
                  page,
                });
                rows.push(...(data as unknown as ObservationRow[]).filter((o) => wanted.has(o.traceId)));
                if (data.length < 100) break;
              }
              return { data: rows };
            },
          }
        );

        const byTrace = new Map<string, { name: string | null; categories: Set<string> }>();
        const scannedTraceIds: string[] = [];
        for (const row of res.data) {
          const traceId = row.traceId;
          if (!traceId) continue;
          if (!scannedTraceIds.includes(traceId)) {
            if (scannedTraceIds.length >= args.limit) continue;
            scannedTraceIds.push(traceId);
          }
          const raw = JSON.stringify({
            input: row.input,
            output: row.output,
            statusMessage: row.statusMessage,
          });
          const categories = scanTextForPolicyViolations(raw);
          if (categories.length > 0) {
            const entry = byTrace.get(traceId) ?? { name: row.name ?? null, categories: new Set() };
            categories.forEach((c) => entry.categories.add(c));
            byTrace.set(traceId, entry);
          }
        }
        const findings = Array.from(byTrace.entries()).map(([traceId, f]) => ({
          traceId,
          name: f.name,
          categories: [...f.categories],
        }));

        return okResult({
          project: ctx.name,
          apiVersion: res.apiVersion,
          observationsScanned: res.data.length,
          tracesScanned: scannedTraceIds.length,
          violationsFound: findings.length,
          findings,
        });
      } catch (error) {
        return errorResult("Failed to scan traces for policy violations", error);
      }
    }
  );

  registerTool(
    "trace-agent-handoffs",
    "read",
    "Correlate multi-agent traces across a shared sessionId into a chronological handoff timeline with per-step cost and latency.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      sessionId: z.string().max(INPUT_LIMITS.id).min(1).describe("Langfuse session ID."),
      fromTimestamp: timestamp().optional().describe("Start of the lookup window (ISO 8601). Defaults to 30 days ago."),
      toTimestamp: timestamp().optional().describe("End of the time window (ISO 8601). Defaults to now."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await fetchSession(
          registry,
          ctx,
          args.sessionId,
          resolveTimeRange(args.fromTimestamp, args.toTimestamp, TRACE_LOOKBACK_HOURS)
        );
        let handoffs: Array<Record<string, unknown>>;
        if (res.apiVersion === "v1-fallback" && "legacy" in res) {
          // The v3 session object has no cost or latency; the trace list does.
          const listed = await ctx.breaker.execute(() =>
            ctx.api.traceList({ sessionId: args.sessionId, limit: 100, page: 1 })
          );
          const details = new Map(listed.data.map((t) => [t.id, t]));
          const traces = (res.legacy.traces ?? []) as Array<{
            id: string;
            name?: string | null;
            timestamp?: string;
            userId?: string | null;
            tags?: string[];
          }>;
          handoffs = [...traces]
            .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
            .map((t, idx) => ({
              step: idx + 1,
              traceId: t.id,
              name: t.name,
              timestamp: t.timestamp,
              userId: t.userId,
              tags: t.tags,
              latencySeconds: details.get(t.id)?.latency ?? null,
              totalCost: details.get(t.id)?.totalCost ?? null,
            }));
        } else {
          handoffs = buildHandoffTimeline("rows" in res ? res.rows : []);
        }
        return okResult({
          project: ctx.name,
          apiVersion: res.apiVersion,
          sessionId: args.sessionId,
          totalHandoffs: handoffs.length,
          handoffs,
        });
      } catch (error) {
        return errorResult(`Failed to correlate handoffs for session '${args.sessionId}'`, error);
      }
    }
  );

  registerTool(
    "audit-evaluator-drift",
    "read",
    "Compare human ANNOTATION scores against automated EVAL (LLM-as-a-Judge) scores over a bounded window to detect judge drift or bias.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      scoreName: z.string().max(INPUT_LIMITS.name).optional().describe("Compare only scores with this name. Omit to compare every score name."),
      lookbackDays: z.coerce.number().int().min(1).max(30).default(14).describe("How many days back to look (1-30)."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackDays * 24);
        const readScores = (source: "EVAL" | "ANNOTATION") =>
          fetchScores(
            registry,
            ctx,
            { range, name: args.scoreName, source, fields: "details" },
            {
              maxRows: 1000,
              fallback: async () => {
                const legacy = await ctx.api.scoreV2Get({
                  fromTimestamp: range.fromTimestamp,
                  toTimestamp: range.toTimestamp,
                  name: args.scoreName,
                  source,
                  limit: 100,
                  page: 1,
                });
                return { data: legacy.data };
              },
            }
          );
        const [evalScores, humanScores] = await Promise.all([
          readScores("EVAL"),
          readScores("ANNOTATION"),
        ]);

        const avg = (items: Array<{ value?: unknown }>) => {
          const nums = items
            .map((i) => i.value)
            .filter((v): v is number => typeof v === "number");
          return nums.length > 0
            ? Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(4))
            : null;
        };

        const evalAvg = avg(evalScores.data);
        const humanAvg = avg(humanScores.data);
        const driftDelta =
          evalAvg !== null && humanAvg !== null
            ? Number(Math.abs(evalAvg - humanAvg).toFixed(4))
            : null;

        return okResult({
          project: ctx.name,
          apiVersion: evalScores.apiVersion,
          scoreName: args.scoreName ?? "all",
          evalCount: evalScores.data.length,
          humanAnnotationCount: humanScores.data.length,
          evalMean: evalAvg,
          humanAnnotationMean: humanAvg,
          absoluteDriftDelta: driftDelta,
          driftAlert: driftDelta !== null && driftDelta >= 0.15,
        });
      } catch (error) {
        return errorResult("Failed to audit evaluator drift", error);
      }
    }
  );

  registerTool(
    "verify-audit-chain",
    "read",
    "Re-verify the governance audit log end to end (SHA-512 hash chain, plus the HMAC when a key is set) and report failed writes. Detects edited, reordered or removed entries; entries cut from the end are only visible by comparing lastHash with chainTip.",
    {},
    async () => {
      const sink = {
        chainTip: auditLogger.getLastHash(),
        keyed: auditLogger.keyed,
        writeFailures: auditLogger.writeFailures,
        webhookFailures: auditLogger.webhookFailures,
      };
      if (!config.auditLogPath) {
        return okResult({
          verified: false,
          reason: "MCP_AUDIT_LOG_PATH is not set, so there is no log file to verify.",
          sink,
        });
      }
      try {
        await auditLogger.flush(); // the first entries may not be on disk yet
        const { size } = await stat(config.auditLogPath);
        if (size > MAX_VERIFY_BYTES) {
          return okResult({
            verified: false,
            reason: `The audit log is ${size} bytes; this tool verifies up to ${MAX_VERIFY_BYTES}. Rotate it or verify it offline.`,
            sink,
          });
        }
        // Other calls keep appending, so flush until the tip holds still. The
        // file is then read synchronously, with nothing written in between.
        for (let i = 0; i < 10; i++) {
          sink.chainTip = auditLogger.getLastHash();
          await auditLogger.flush();
          if (sink.chainTip === auditLogger.getLastHash()) break;
        }
        const chain = verifyAuditLogFile(config.auditLogPath, { hmacKey: config.auditHmacKey });
        return okResult({
          verified: chain.valid && chain.lastHash === sink.chainTip,
          endsAtChainTip: chain.lastHash === sink.chainTip,
          chain,
          sink,
        });
      } catch (error) {
        return errorResult("Failed to verify audit chain", error);
      }
    }
  );

  registerTool(
    "audit-cnsa2-posture",
    "read",
    "Evaluate this MCP server deployment against NSA CNSA 2.0 readiness (256-bit token entropy, HTTPS/TLS transport, SHA-512 audit chain, JWKS verification).",
    {},
    async () => {
      const checks: Array<{ control: string; status: "PASS" | "WARN"; detail: string }> = [
        {
          control: "Audit Chain Integrity (SHA-512 chain + HMAC-SHA-512 key)",
          status: auditLogger.keyed && auditLogger.writeFailures === 0 ? "PASS" : "WARN",
          detail: `SHA-512 hash chain (tip: ${auditLogger.getLastHash().slice(0, 16)}...). ${
            auditLogger.keyed
              ? "Entries are MAC'd with MCP_AUDIT_HMAC_KEY."
              : "Unkeyed: set MCP_AUDIT_HMAC_KEY so a file writer cannot silently rewrite history."
          }${auditLogger.writeFailures > 0 ? ` ${auditLogger.writeFailures} audit write failure(s) since start.` : ""}`,
        },
        {
          control: "HITL Approval Gate for Writes (HMAC-SHA-512, out-of-band)",
          status: config.readOnly || config.requireWriteApproval ? "PASS" : "WARN",
          detail: config.readOnly
            ? "MCP_READ_ONLY=true: no write tools are exposed."
            : config.requireWriteApproval
              ? `MCP_REQUIRE_WRITE_APPROVAL=true: write tools need a person's approval (${config.approvalMode === "token" ? "out-of-band token only" : "in-chat prompt or out-of-band token"}).`
              : "Write tools run without human approval. Set MCP_REQUIRE_WRITE_APPROVAL=true and MCP_APPROVAL_SECRET.",
        },
        (() => {
          const [maj, min] = (process.versions.openssl ?? "0.0").split(".").map(Number);
          const ok = maj > 3 || (maj === 3 && min >= 5);
          return {
            control: "Runtime OpenSSL >= 3.5 (ML-KEM / ML-DSA capable)",
            status: ok ? ("PASS" as const) : ("WARN" as const),
            detail: `Node ${process.versions.node} links OpenSSL ${process.versions.openssl}.${ok ? "" : " Run on Node 24+ (OpenSSL 3.5.x)."}`,
          };
        })(),
        {
          control: "Audit Webhook Authenticity (HMAC-SHA-512 signature)",
          status: !config.auditWebhookUrl || auditLogger.keyed ? "PASS" : "WARN",
          detail: !config.auditWebhookUrl
            ? "No audit webhook configured."
            : auditLogger.keyed
              ? "Webhook deliveries carry X-Audit-Signature: sha512=<HMAC>."
              : "Webhook deliveries are unsigned; set MCP_AUDIT_HMAC_KEY.",
        },
        {
          control: "Langfuse Upstream TLS",
          status: config.langfuseBaseUrl.startsWith("https://") ? "PASS" : "WARN",
          detail: config.langfuseBaseUrl.startsWith("https://")
            ? "LANGFUSE_BASEURL uses HTTPS. Ensure edge proxy prefers TLS 1.3 + TLS_AES_256_GCM_SHA384 + ML-KEM-1024."
            : "LANGFUSE_BASEURL is plain HTTP. Terminate TLS 1.3 in front of Langfuse.",
        },
        {
          control: "Bearer Token Entropy (>= 256-bit)",
          status:
            !config.authToken || config.authToken.length >= 43 ? "PASS" : "WARN",
          detail: !config.authToken
            ? "No static MCP_AUTH_TOKEN set (stdio or OAuth mode)."
            : config.authToken.length >= 43
              ? "MCP_AUTH_TOKEN meets >= 256-bit length guidance."
              : "MCP_AUTH_TOKEN is shorter than 43 chars; generate with `openssl rand -hex 32`.",
        },
        {
          control: "Cryptographic OAuth JWKS Verification",
          status:
            !config.oauthIssuer || config.oauthJwksUri ? "PASS" : "WARN",
          detail: !config.oauthIssuer
            ? "OAuth 2.1 issuer not enabled."
            : config.oauthJwksUri
              ? "MCP_OAUTH_JWKS_URI configured for native node:crypto signature verification."
              : "MCP_OAUTH_ISSUER is set without MCP_OAUTH_JWKS_URI; configure JWKS URI for end-to-end verification.",
        },
        {
          control: "OAuth Scope Enforcement",
          status: !config.oauthIssuer || config.oauthRequireScopes ? "PASS" : "WARN",
          detail: !config.oauthIssuer
            ? "OAuth 2.1 issuer not enabled."
            : config.oauthRequireScopes
              ? `Tokens need mcp:read or mcp:write; algorithms accepted: ${config.oauthAllowedAlgs.join(", ")}.`
              : "MCP_OAUTH_REQUIRE_SCOPES=false: tokens without an mcp scope get write access.",
        },
        (() => {
          const hosts = outboundAllowlist();
          return {
            control: "Outbound Host Allowlist",
            status: hosts ? ("PASS" as const) : ("WARN" as const),
            detail: hosts
              ? `Outbound requests are limited to ${hosts.length} host(s); redirects are not followed.`
              : "No outbound allowlist is active.",
          };
        })(),
        {
          control: "Protected Label Approval",
          status: config.readOnly || !config.allowProductionWrites ? "PASS" : "WARN",
          detail: config.allowProductionWrites
            ? "MCP_ALLOW_PRODUCTION_WRITES=true: protected labels can be assigned without this check."
            : `Assigning ${config.protectedLabels.join(", ")} needs a person's approval.`,
        },
        {
          control: "Immutable Audit Log Persistence",
          status: auditLogger.sinkConfigured && auditLogger.writeFailures === 0 ? "PASS" : "WARN",
          detail:
            config.auditLogPath || config.auditWebhookUrl
              ? "Audit log sink configured."
              : "Set MCP_AUDIT_LOG_PATH or MCP_AUDIT_WEBHOOK_URL to stream SHA-512 chained logs to your SIEM.",
        },
      ];

      return okResult({
        standard: "NSA CNSA 2.0 (ML-KEM-1024, ML-DSA-87, AES-256-GCM, SHA-384/512)",
        checks,
        edgeTlsNote:
          "Configure your reverse proxy (OpenSSL 3.5+ / Nginx / Caddy / Cloudflare Tunnel) for TLS 1.3 with TLS_AES_256_GCM_SHA384 and ML-KEM-1024 key exchange. See docs/CNSA-2.0-HARDENING.md.",
      });
    }
  );
}
