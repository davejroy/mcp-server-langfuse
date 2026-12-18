/**
 * Toolset: platform.
 */

import { safeFetch } from "../net.js";
import type { ToolContext } from "./context.js";
import { FIELDS, fetchObservationRows, fetchScores, type ObservationRow } from "../v4-read.js";
import { describeError } from "../langfuse-client.js";
import { errorResult, okResult, resolveTimeRange } from "../utils.js";
import { isBlockedMetadataHost } from "../security.js";
import { z } from "zod";

export function registerPlatformTools(t: ToolContext): void {
  const { registry, config, registerTool } = t;

  registerTool(
    "list-projects",
    "read",
    "List configured Langfuse project profiles available to this MCP server (with base URLs and circuit breaker state).",
    {},
    async () =>
      okResult({
        defaultProject: registry.defaultProjectName,
        readOnlyMode: config.readOnly,
        apiVersionMode: config.apiVersion,
        profiles: registry.listProfiles(),
      })
  );

  registerTool(
    "check-ai-gateway",
    "read",
    "Verify the operator-configured self-hosted Langfuse AI Gateway endpoint (LANGFUSE_AI_GATEWAY_PUBLIC_URL), check TLS/public-host hygiene, and list available models.",
    {},
    async () => {
      const targetUrl = config.aiGatewayPublicUrl?.replace(/\/+$/, "");
      if (!targetUrl) {
        return errorResult(
          "AI Gateway URL not configured",
          "Set LANGFUSE_AI_GATEWAY_PUBLIC_URL (e.g. https://gateway.yourdomain.com) in server environment variables."
        );
      }
      if (isBlockedMetadataHost(targetUrl)) {
        return errorResult(
          "Blocked AI Gateway URL (SSRF protection)",
          "LANGFUSE_AI_GATEWAY_PUBLIC_URL cannot target cloud metadata or link-local addresses."
        );
      }

      const warnings: string[] = [];
      const parsed = new URL(targetUrl);
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
        warnings.push(
          "Gateway URL points to localhost (Docker Compose default :3031). Remote coding agents (ChatGPT, Codex, Claude Code) require a public HTTPS origin."
        );
      }
      if (parsed.protocol !== "https:") {
        warnings.push(
          "Gateway URL is not HTTPS. Terminate TLS in front of the self-hosted AI Gateway before issuing gateway API keys."
        );
      }

      if (!config.aiGatewayKey) {
        return okResult({
          gatewayUrl: targetUrl,
          authenticatedCheck: false,
          warnings: [
            ...warnings,
            "LANGFUSE_GATEWAY_KEY is not set; skipped live /openai/v1/models discovery.",
          ],
        });
      }

      try {
        const res = await safeFetch(`${targetUrl}/openai/v1/models`, {
          headers: {
            Authorization: `Bearer ${config.aiGatewayKey}`,
          },
        });
        if (!res.ok) {
          return errorResult(
            `AI Gateway returned HTTP ${res.status}`,
            await res.text()
          );
        }
        const payload = (await res.json()) as { data?: Array<{ id: string }> };
        const modelIds = (payload.data ?? []).map((m) => m.id);
        return okResult({
          gatewayUrl: targetUrl,
          authenticatedCheck: true,
          availableModelCount: modelIds.length,
          models: modelIds,
          warnings,
        });
      } catch (error) {
        return errorResult(`Failed to reach AI Gateway at ${targetUrl}`, error);
      }
    }
  );

  registerTool(
    "audit-langfuse-health",
    "read",
    "Audit the deployed Langfuse instance against Langfuse manual best practices: checks API health, error observations, prompt label hygiene, AI Gateway readiness, and evaluation score coverage.",
    {
      project: z.string().optional(),
      lookbackHours: z.coerce.number().int().min(1).max(168).default(24),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(undefined, undefined, args.lookbackHours);

        // Each data source degrades to "empty" on failure, but the failure is
        // reported in `dataSourceErrors` instead of being silently swallowed
        // (a swallowed 404 used to read as "0 traces in the window").
        const dataSourceErrors: Array<{ source: string; error: string }> = [];
        const soft = async <T>(source: string, fn: () => Promise<T>, empty: T): Promise<T> => {
          try {
            return await fn();
          } catch (e) {
            dataSourceErrors.push({ source, error: await describeError(e) });
            return empty;
          }
        };

        const [health, projects, promptsRes, rootRows, errorRows, scoreConfigsRes] =
          await Promise.all([
            ctx.call((o) => ctx.client.api.health.health({}, o))
              .catch(async (e) => ({ status: "ERROR", error: await describeError(e) })),
            soft("projects", () => ctx.call((o) => ctx.client.api.projects.get({}, o)), { data: [] } as Awaited<
              ReturnType<typeof ctx.client.api.projects.get>
            >),
            soft("prompts", () => ctx.call((o) => ctx.client.api.prompts.list({ limit: 50, page: 1 }, o)), {
              data: [],
            } as unknown as Awaited<ReturnType<typeof ctx.client.api.prompts.list>>),
            soft(
              "traces (root observations)",
              () =>
                fetchObservationRows(
                  registry,
                  ctx,
                  { range, fields: FIELDS.list, isRootObservation: true },
                  {
                    maxRows: 25,
                    fallback: async () => {
                      const legacy = await ctx.legacy.traceList({
                        fromTimestamp: range.fromTimestamp,
                        toTimestamp: range.toTimestamp,
                        limit: 25,
                        page: 1,
                      });
                      return { data: legacy.data as unknown as ObservationRow[] };
                    },
                  }
                ),
              { apiVersion: "v2", data: [] as ObservationRow[] } as Awaited<
                ReturnType<typeof fetchObservationRows>
              >
            ),
            soft(
              "error observations",
              () =>
                fetchObservationRows(
                  registry,
                  ctx,
                  { range, level: "ERROR" },
                  {
                    maxRows: 100,
                    fallback: async () => {
                      const legacy = await ctx.legacy.observationsGetMany({
                        fromStartTime: range.fromTimestamp,
                        toStartTime: range.toTimestamp,
                        limit: 100,
                        page: 1,
                      });
                      return {
                        data: legacy.data.filter(
                          (o) => o.level === "ERROR"
                        ) as unknown as ObservationRow[],
                      };
                    },
                  }
                ),
              { apiVersion: "v2", data: [] as ObservationRow[] } as Awaited<
                ReturnType<typeof fetchObservationRows>
              >
            ),
            soft("score configs", () => ctx.call((o) => ctx.client.api.scoreConfigs.get({ limit: 50, page: 1 }, o)), {
              data: [],
            } as unknown as Awaited<ReturnType<typeof ctx.client.api.scoreConfigs.get>>),
          ]);

        // On v4 the sampled rows are root observations; on v3 they are legacy traces.
        const sampledTraces = rootRows.data as Array<
          ObservationRow & { scores?: unknown[]; tags?: string[] | null }
        >;
        const sampledTraceIds = sampledTraces
          .map((t) => (rootRows.apiVersion === "v1-fallback" ? t.id : t.traceId))
          .filter((id): id is string => typeof id === "string");

        let tracesWithoutScores = 0;
        if (rootRows.apiVersion === "v1-fallback") {
          tracesWithoutScores = sampledTraces.filter(
            (t) => !t.scores || t.scores.length === 0
          ).length;
        } else if (sampledTraceIds.length > 0) {
          const scored = await soft(
            "scores (v3)",
            () =>
              fetchScores(
                registry,
                ctx,
                { range, traceIds: sampledTraceIds, fields: "subject" },
                {
                  maxRows: 100,
                  fallback: async () => ({ data: [] }),
                }
              ),
            { apiVersion: "v3", data: [] } as Awaited<ReturnType<typeof fetchScores>>
          );
          const scoredIds = new Set(
            scored.data.map((s) => {
              const subject = s.subject as { traceId?: string } | undefined;
              return subject?.traceId ?? (s.traceId as string | undefined);
            })
          );
          tracesWithoutScores = sampledTraceIds.filter((id) => !scoredIds.has(id)).length;
        }

        const errorObservations = errorRows.data;
        const promptsWithoutProd = promptsRes.data
          .filter((p) => !p.labels.includes("production"))
          .map((p) => p.name);
        const tracesRes = { data: sampledTraces };
        const tracesWithoutTags = tracesRes.data.filter(
          (t) => !t.tags || t.tags.length === 0
        ).length;

        const recommendations: string[] = [];
        if (dataSourceErrors.length > 0) {
          recommendations.push(
            `${dataSourceErrors.length} data source(s) could not be read (${dataSourceErrors.map((e) => e.source).join(", ")}); the related counts below are incomplete. See dataSourceErrors.`
          );
        }
        if (promptsWithoutProd.length > 0) {
          recommendations.push(
            `${promptsWithoutProd.length} prompt(s) lack a 'production' label (${promptsWithoutProd.slice(0, 5).join(", ")}). Use promote-prompt-label to decouple prompt rollouts from code deploys.`
          );
        }
        if (errorObservations.length > 0) {
          recommendations.push(
            `Detected ${errorObservations.length} ERROR-level observation(s) in the last ${args.lookbackHours}h. Run list-observations with level='ERROR' and promote key failures via promote-trace-to-dataset.`
          );
        }
        if (tracesRes.data.length > 0 && tracesWithoutScores === tracesRes.data.length) {
          recommendations.push(
            `None of the last ${tracesRes.data.length} sampled traces have evaluation scores. Define ScoreConfigs and attach automated LLM-as-a-Judge or guardrail scores via create-score.`
          );
        }
        if (scoreConfigsRes.data.length === 0) {
          recommendations.push(
            "No ScoreConfigs defined yet. Create ScoreConfigs in Langfuse to enforce consistent numeric/categorical/boolean scoring schemas."
          );
        }
        if (tracesRes.data.length > 0 && tracesWithoutTags > tracesRes.data.length / 2) {
          recommendations.push(
            `${tracesWithoutTags}/${tracesRes.data.length} sampled traces have no tags. Add environment, agent, or pipeline tags to speed up filtering and cost attribution.`
          );
        }
        if (!config.aiGatewayPublicUrl) {
          recommendations.push(
            "LANGFUSE_AI_GATEWAY_PUBLIC_URL is not configured on this MCP server. Set it to your self-hosted AI Gateway HTTPS origin to enable check-ai-gateway diagnostics and dataset experiments."
          );
        } else if (config.aiGatewayPublicUrl.includes("localhost")) {
          recommendations.push(
            "LANGFUSE_AI_GATEWAY_PUBLIC_URL points to localhost. Replace it with your public HTTPS gateway origin so remote agents can route through it."
          );
        }
        if (recommendations.length === 0) {
          recommendations.push(
            "Deployment telemetry, prompt labels, and scoring coverage look healthy across the sampled window."
          );
        }

        return okResult({
          project: ctx.name,
          baseUrl: ctx.profile.baseUrl,
          aiGatewayPublicUrl: config.aiGatewayPublicUrl ?? null,
          circuitState: ctx.breaker.getState(),
          readOnlyMode: config.readOnly,
          lookbackHours: args.lookbackHours,
          health,
          projects: projects.data,
          apiVersions: {
            traces: rootRows.apiVersion,
            errorObservations: errorRows.apiVersion,
          },
          summary: {
            totalPromptsSampled: promptsRes.data.length,
            promptsMissingProductionLabel: promptsWithoutProd.length,
            recentTracesSampled: tracesRes.data.length,
            recentErrorObservations: errorObservations.length,
            recentErrorObservationsCapped: errorObservations.length >= 100,
            tracesWithoutScores,
            tracesWithoutTags,
            definedScoreConfigs: scoreConfigsRes.data.length,
          },
          dataSourceErrors,
          recommendations,
        });
      } catch (error) {
        return errorResult("Failed to complete Langfuse health audit", error);
      }
    }
  );
}
