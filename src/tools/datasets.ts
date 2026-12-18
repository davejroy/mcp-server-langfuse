/**
 * Toolset: datasets.
 */

import type { ChatPromptClient, TextPromptClient } from "@langfuse/client";
import { getPromptClient } from "../langfuse-client.js";
import { safeFetch } from "../net.js";
import type { ToolContext } from "./context.js";
import { SERVER_NAME } from "../version.js";
import { TRACE_LOOKBACK_HOURS } from "./context.js";
import { buildExperimentOtlpPayload, newExperimentId, postOtlpTraces, resolveDatasetId, type ExperimentItemResult } from "../experiments.js";
import { errorResult, mapWithConcurrency, okResult, resolveTimeRange } from "../utils.js";
import { fetchExperiments, fetchTrace, datasetItemFromTrace } from "../v4-read.js";
import { z } from "zod";

export function registerDatasetsTools(t: ToolContext): void {
  const { registry, config, registerTool } = t;

  registerTool(
    "list-datasets",
    "read",
    "List evaluation datasets stored in Langfuse.",
    {
      project: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      page: z.coerce.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.call((o) => ctx.client.api.datasets.list({
            limit: args.limit,
            page: args.page,
          }, o));
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to list datasets", error);
      }
    }
  );

  registerTool(
    "list-dataset-runs",
    "read",
    "List experiment runs for a specific Langfuse dataset (Experiments API on Langfuse v4, legacy dataset-runs fallback on v3).",
    {
      project: z.string().optional(),
      datasetName: z.string().min(1),
      fromStartTime: z
        .string()
        .optional()
        .describe("Earliest experiment start to include (Langfuse v4 requires a bound; default 90 days)."),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      cursor: z.string().optional().describe("Langfuse v4 pagination cursor from a previous call."),
      page: z.coerce.number().int().min(1).default(1).describe("Legacy (Langfuse v3) page number."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const fromStartTime =
          args.fromStartTime ?? resolveTimeRange(undefined, undefined, 24 * 90).fromTimestamp;
        const res = await fetchExperiments(registry, ctx, args.datasetName, {
          fromStartTime,
          limit: args.limit,
          cursor: args.cursor,
          fallback: () =>
            ctx.legacy.datasetsGetRuns({
              datasetName: args.datasetName,
              limit: args.limit,
              page: args.page,
            }),
        });
        return okResult({
          project: ctx.name,
          datasetName: args.datasetName,
          ...res,
        });
      } catch (error) {
        return errorResult(
          `Failed to list runs for dataset '${args.datasetName}'`,
          error
        );
      }
    }
  );

  registerTool(
    "promote-trace-to-dataset",
    "write",
    "Automation: fetch a production trace by ID and save its input/output directly into a Langfuse dataset as a regression test item linked to sourceTraceId.",
    {
      project: z.string().optional(),
      traceId: z.string().min(1),
      datasetName: z.string().min(1),
      expectedOutput: z.unknown().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      fromTimestamp: z
        .string()
        .optional()
        .describe("Trace lookup window start (Langfuse v4; default 30 days back)."),
      toTimestamp: z.string().optional(),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const { trace } = await fetchTrace(
          registry,
          ctx,
          args.traceId,
          resolveTimeRange(args.fromTimestamp, args.toTimestamp, TRACE_LOOKBACK_HOURS)
        );
        const traceId = typeof trace.id === "string" ? trace.id : args.traceId;
        const built = datasetItemFromTrace(trace);
        const item = await ctx.call((o) => ctx.client.api.datasetItems.create({
            datasetName: args.datasetName,
            input: built.input,
            expectedOutput: args.expectedOutput ?? built.expectedOutput,
            sourceTraceId: traceId,
            metadata: {
              promotedBy: SERVER_NAME,
              traceName: trace.name,
              traceTags: trace.tags,
              inputSource: built.inputSource,
              ...(args.metadata ?? {}),
            },
          }, o));
        return okResult({
          message: `Promoted trace '${args.traceId}' into dataset '${args.datasetName}'.`,
          datasetItem: item,
        });
      } catch (error) {
        return errorResult(
          `Failed to promote trace '${args.traceId}' to dataset '${args.datasetName}'`,
          error
        );
      }
    }
  );

  registerTool(
    "run-dataset-experiment",
    "write",
    "Automation: run a Langfuse prompt version against items in a dataset via the Langfuse AI Gateway and record the results as a Langfuse experiment (OTel experiment spans on Langfuse v4, dataset-run-items on v3).",
    {
      project: z.string().optional(),
      datasetName: z.string().min(1).describe("Target Langfuse dataset name."),
      promptName: z.string().min(1).describe("Langfuse prompt name to evaluate."),
      promptLabel: z.string().optional().describe("Prompt label (e.g. 'staging' or 'production')."),
      model: z
        .string()
        .min(1)
        .describe("AI Gateway model ID (e.g. 'openai:gpt-4o-mini' or 'route:default')."),
      runName: z
        .string()
        .min(1)
        .describe("Unique name for this experiment run (e.g. 'prompt-v4-eval-2026-12-10')."),
      maxItems: z.coerce.number()
        .int()
        .min(1)
        .max(25)
        .default(5)
        .describe("Maximum dataset items to evaluate in one call (1-25, default 5)."),
    },
    async (args) => {
      if (!config.aiGatewayPublicUrl || !config.aiGatewayKey) {
        return errorResult(
          "AI Gateway credentials required for run-dataset-experiment",
          "Set LANGFUSE_AI_GATEWAY_PUBLIC_URL and LANGFUSE_GATEWAY_KEY."
        );
      }

      try {
        const ctx = registry.get(args.project);
        const [itemsRes, prompt] = await Promise.all([
          ctx.call((o) => ctx.client.api.datasetItems.list({
              datasetName: args.datasetName,
              limit: args.maxItems,
              page: 1,
            }, o)),
          getPromptClient(ctx, args.promptName, {
            label: args.promptLabel ?? config.defaultPromptLabel,
            cacheTtlSeconds: config.promptCacheTtlSeconds,
          }),
        ]);

        const results = await mapWithConcurrency(
          itemsRes.data,
          Math.min(config.maxConcurrency, 3),
          async (item) => {
            const startedAt = Date.now();
            const vars: Record<string, string> = {};
            if (item.input && typeof item.input === "object" && !Array.isArray(item.input)) {
              for (const [k, v] of Object.entries(item.input as Record<string, unknown>)) {
                vars[k] = typeof v === "string" ? v : JSON.stringify(v);
              }
            } else if (item.input !== undefined) {
              vars.input = String(item.input);
            }

            const messages =
              prompt.type === "chat"
                ? (prompt as ChatPromptClient).compile(vars).filter((m: { role?: unknown }) => typeof m.role === "string")
                : [{ role: "user", content: (prompt as TextPromptClient).compile(vars) }];

            const gwRes = await safeFetch(
              `${config.aiGatewayPublicUrl}/openai/v1/chat/completions`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${config.aiGatewayKey}`,
                },
                body: JSON.stringify({
                  model: args.model,
                  messages,
                }),
              }
            );

            const latencyMs = Date.now() - startedAt;
            if (!gwRes.ok) {
              return {
                datasetItemId: item.id,
                status: "error",
                latencyMs,
                error: `HTTP ${gwRes.status}: ${await gwRes.text()}`,
              };
            }

            const completion = (await gwRes.json()) as {
              choices?: Array<{ message?: { content?: string } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
            };
            const output = completion.choices?.[0]?.message?.content ?? "";
            return {
              datasetItemId: item.id,
              status: "ok",
              latencyMs,
              outputPreview: output.slice(0, 240),
              _result: {
                datasetItemId: item.id,
                input: item.input,
                expectedOutput: item.expectedOutput ?? undefined,
                output,
                model: args.model,
                messages,
                startTimeMs: startedAt,
                endTimeMs: startedAt + latencyMs,
                usage: {
                  promptTokens: completion.usage?.prompt_tokens,
                  completionTokens: completion.usage?.completion_tokens,
                  totalTokens: completion.usage?.total_tokens,
                },
              } as ExperimentItemResult,
            };
          }
        );

        const okItems = results
          .map((r) => (r as { _result?: ExperimentItemResult })._result)
          .filter((r): r is ExperimentItemResult => r !== undefined);
        const promptMeta = { promptName: prompt.name, promptVersion: prompt.version, model: args.model };
        let ingestion: Record<string, unknown> = { mode: "none", reason: "no successful items" };
        const traceIdByItem = new Map<string, string>();

        // Legacy path (Langfuse v3): trace via ingestion API + POST /dataset-run-items.
        const legacyLink = async () => {
          for (const r of okItems) {
            const trace = { id: crypto.randomUUID() };
            await ctx.breaker.execute(() =>
              ctx.legacy.createTrace({
                id: trace.id,
                name: `experiment:${args.runName}`,
                input: r.input,
                output: r.output,
                metadata: { datasetName: args.datasetName, datasetItemId: r.datasetItemId, ...promptMeta },
              })
            );
            await ctx.breaker.execute(() =>
              ctx.legacy.datasetRunItemsCreate({
                runName: args.runName,
                datasetItemId: r.datasetItemId,
                traceId: trace.id,
                metadata: promptMeta,
              })
            );
            traceIdByItem.set(r.datasetItemId, trace.id);
          }
          return { mode: "v1-dataset-run-items", runName: args.runName };
        };

        if (okItems.length > 0) {
          if (config.apiVersion === "v1") {
            ingestion = await legacyLink();
          } else {
            // Langfuse v4: experiments are recorded via OTLP spans with langfuse.experiment.* attributes.
            try {
              const datasetId = await ctx.breaker.execute(() => resolveDatasetId(ctx, args.datasetName));
              const experimentId = newExperimentId();
              const { payload, traces } = buildExperimentOtlpPayload(
                {
                  experimentId,
                  name: args.runName,
                  datasetId,
                  description: `Prompt ${prompt.name} v${prompt.version} on ${args.model}`,
                  metadata: { prompt_name: prompt.name, prompt_version: prompt.version, model: args.model },
                  environment: "experiment",
                },
                okItems,
                SERVER_NAME
              );
              await ctx.breaker.execute(() => postOtlpTraces(ctx, payload));
              for (const t of traces) traceIdByItem.set(t.datasetItemId, t.traceId);
              ingestion = { mode: "otel-experiment", experimentId, datasetId, environment: "experiment" };
            } catch (otelError) {
              const msg = otelError instanceof Error ? otelError.message : String(otelError);
              if (config.apiVersion === "auto" && /HTTP (404|405|501)/.test(msg)) {
                ingestion = { ...(await legacyLink()), otelFallbackReason: msg };
              } else {
                throw otelError;
              }
            }
          }
        }
        for (const r of results as Array<Record<string, unknown>>) {
          delete r._result;
          const tid = traceIdByItem.get(String(r.datasetItemId));
          if (tid) r.traceId = tid;
        }

        return okResult({
          project: ctx.name,
          datasetName: args.datasetName,
          runName: args.runName,
          promptName: prompt.name,
          promptVersion: prompt.version,
          model: args.model,
          evaluatedItems: results.length,
          ingestion,
          results,
        });
      } catch (error) {
        return errorResult("Failed to run dataset experiment", error);
      }
    }
  );
}
