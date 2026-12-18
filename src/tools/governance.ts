/**
 * Toolset: governance.
 */

import type { ToolContext } from "./context.js";
import { TRACE_LOOKBACK_HOURS } from "./context.js";
import { analyzeAgentAnomalies, analyzeReasoningEfficiency, scanTextForPolicyViolations, verifyAuditLogFile } from "../governance.js";
import { outboundPolicy } from "../net.js";
import { buildDailyMetricsQuery, buildHandoffTimeline, dailyCostsFromMetricsV2, FIELDS, fetchObservationRows, fetchScores, fetchSession, normalizeObservation, type ObservationRow } from "../v4-read.js";
import { errorResult, okResult, resolveTimeRange } from "../utils.js";
import { z } from "zod";

export function registerGovernanceTools(t: ToolContext): void {
  const { registry, config, auditLogger, registerTool } = t;

  registerTool(
    "detect-agent-anomalies",
    "read",
    "Inspect observations for a trace or time window to detect runaway tool-call loops, step-over-step context blowups, and high error ratios.",
    {
      project: z.string().optional(),
      traceId: z.string().optional(),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24),
      limit: z.coerce.number().int().min(1).max(100).default(100),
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
              const legacy = await ctx.legacy.observationsGetMany({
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
      project: z.string().optional(),
      traceId: z.string().optional(),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24),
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
              const legacy = await ctx.legacy.observationsGetMany({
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
      project: z.string().optional(),
      lookbackDays: z.coerce.number().int().min(1).max(30).default(7),
      monthlyBudgetUsd: z.coerce.number().positive().optional(),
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
            ctx.legacy.metricsDaily({
              fromTimestamp: range.fromTimestamp,
              toTimestamp: range.toTimestamp,
              limit: args.lookbackDays,
              page: 1,
            })
        );
        const costs =
          daily.apiVersion === "v1-fallback"
            ? (daily.data as { data: Array<{ totalCost?: number }> }).data.map((d) =>
                Number(d.totalCost ?? 0)
              )
            : dailyCostsFromMetricsV2(
                ((daily.data as unknown as { data?: Array<Record<string, unknown>> }).data ?? [])
              ).map((d) => d.cost);
        const totalCost = costs.reduce((a, b) => a + b, 0);
        const avgDaily = costs.length > 0 ? totalCost / costs.length : 0;
        const projectedMonthly = Number((avgDaily * 30).toFixed(4));
        const maxDaily = costs.length > 0 ? Math.max(...costs) : 0;
        const spikeDetected = avgDaily > 0 && maxDaily > avgDaily * 2;
        const budgetAlert =
          args.monthlyBudgetUsd !== undefined && projectedMonthly > args.monthlyBudgetUsd;

        return okResult({
          project: ctx.name,
          apiVersion: daily.apiVersion,
          daysSampled: costs.length,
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
      project: z.string().optional(),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackHours);
        // v4: scan input/output/statusMessage of every observation (not only the
        // trace root) of the most recent `limit` traces. v3: legacy trace I/O.
        const res = await fetchObservationRows(
          registry,
          ctx,
          { range, fields: FIELDS.scan },
          {
            maxRows: Math.max(args.limit * 25, 200),
            pageSize: 200,
            fallback: async () => {
              const legacy = await ctx.legacy.traceList({
                fromTimestamp: range.fromTimestamp,
                toTimestamp: range.toTimestamp,
                limit: args.limit,
                page: 1,
              });
              return {
                data: legacy.data.map((t) => ({
                  id: t.id,
                  traceId: t.id,
                  name: t.name,
                  input: t.input,
                  output: t.output,
                })) as unknown as ObservationRow[],
              };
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
      project: z.string().optional(),
      sessionId: z.string().min(1),
      fromTimestamp: z.string().optional(),
      toTimestamp: z.string().optional(),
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
      project: z.string().optional(),
      scoreName: z.string().optional(),
      lookbackDays: z.coerce.number().int().min(1).max(30).default(14),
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
                const legacy = await ctx.legacy.scoreGet({
                  fromTimestamp: range.fromTimestamp,
                  toTimestamp: range.toTimestamp,
                  name: args.scoreName,
                  source,
                  limit: 100,
                  page: 1,
                });
                return { data: legacy.data as unknown as Array<Record<string, unknown>> };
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
    "Re-verify the SHA-512 hash chain of the governance audit log file end to end and report sink health (write and webhook failures). Detects edited, deleted or reordered entries.",
    {},
    async () => {
      const sink = auditLogger.status();
      if (!config.auditLogPath) {
        return okResult({
          verified: false,
          reason: "MCP_AUDIT_LOG_PATH is not set, so there is no on-disk chain to verify.",
          sink,
        });
      }
      try {
        const result = verifyAuditLogFile(config.auditLogPath);
        return okResult({ verified: result.valid, logPath: config.auditLogPath, result, sink });
      } catch (error) {
        return errorResult("Failed to verify audit chain", error);
      }
    }
  );

  registerTool(
    "audit-cnsa2-posture",
    "read",
    "Evaluate this MCP server deployment against NSA CNSA 2.0 readiness and v3 hardening controls (SHA-512 audit chain, TLS, token entropy, OAuth verification, outbound egress policy, human approval of production changes).",
    {},
    async () => {
      const sink = auditLogger.status();
      const egress = outboundPolicy();
      const checks: Array<{ control: string; status: "PASS" | "WARN"; detail: string }> = [
        {
          control: "Audit Chain Hashing (SHA-512 / FIPS 180-4)",
          status: sink.writeFailures === 0 && sink.webhookFailures === 0 ? "PASS" : "WARN",
          detail:
            `Active SHA-512 hash chain (tip: ${sink.chainTip.slice(0, 16)}...). ` +
            `Sink failures: ${sink.writeFailures} file, ${sink.webhookFailures} webhook.`,
        },
        {
          control: "Langfuse Upstream TLS",
          status: config.langfuseBaseUrl.startsWith("https://") ? "PASS" : "WARN",
          detail: config.langfuseBaseUrl.startsWith("https://")
            ? "LANGFUSE_BASEURL uses HTTPS. Ensure the edge proxy prefers TLS 1.3 + TLS_AES_256_GCM_SHA384 + X25519MLKEM768 or ML-KEM-1024."
            : "LANGFUSE_BASEURL is plain HTTP. Terminate TLS 1.3 in front of Langfuse.",
        },
        {
          control: "Bearer Token Entropy (>= 256-bit)",
          status: !config.authToken || config.authToken.length >= 43 ? "PASS" : "WARN",
          detail: !config.authToken
            ? "No static MCP_AUTH_TOKEN set (stdio or OAuth mode)."
            : config.authToken.length >= 43
              ? "MCP_AUTH_TOKEN meets >= 256-bit length guidance."
              : "MCP_AUTH_TOKEN is shorter than 43 chars; generate with `openssl rand -hex 32`.",
        },
        {
          control: "OAuth Token Verification",
          status: !config.oauthIssuer || config.oauthJwksUri || config.trustProxyJwt ? "PASS" : "WARN",
          detail: !config.oauthIssuer
            ? "OAuth 2.1 issuer not enabled."
            : `JWKS: ${config.oauthJwksUri ? "configured" : "proxy-verified"}; audience required; algorithms pinned to ${config.oauthAllowedAlgs.join(", ")}; scope enforcement ${config.oauthRequireScopes ? "on" : "off"}.`,
        },
        {
          control: "Outbound Egress Policy",
          status: egress.allowedHosts ? "PASS" : "WARN",
          detail: egress.allowedHosts
            ? `Outbound calls limited to ${egress.allowedHosts.length} host(s), ${egress.timeoutMs} ms timeout, redirects not followed.`
            : "No outbound host allowlist is active.",
        },
        {
          control: "Human Approval of Production Changes",
          status: config.allowProductionWrites ? "WARN" : "PASS",
          detail: config.allowProductionWrites
            ? "MCP_ALLOW_PRODUCTION_WRITES=true: production label changes skip human approval."
            : "Assigning the 'production' label requires approval by a person through MCP elicitation.",
        },
        {
          control: "Immutable Audit Log Persistence",
          status: config.auditLogPath || config.auditWebhookUrl ? "PASS" : "WARN",
          detail:
            config.auditLogPath || config.auditWebhookUrl
              ? "Audit log sink configured. Run verify-audit-chain to re-check the file."
              : "Set MCP_AUDIT_LOG_PATH or MCP_AUDIT_WEBHOOK_URL to stream SHA-512 chained logs to your SIEM.",
        },
      ];

      return okResult({
        standard: "NSA CNSA 2.0 (ML-KEM-1024, ML-DSA-87, AES-256-GCM, SHA-384/512)",
        checks,
        edgeTlsNote:
          "Configure your reverse proxy (OpenSSL 3.5+ / Nginx / Caddy / Cloudflare Tunnel) for TLS 1.3 with TLS_AES_256_GCM_SHA384 and ML-KEM key exchange. See docs/CNSA-2.0-HARDENING.md.",
      });
    }
  );
}
