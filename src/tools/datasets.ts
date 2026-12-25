/** Toolset: datasets. */

import type { ChatPromptClient, TextPromptClient } from "@langfuse/client";
import { z } from "zod";
import {
  buildExperimentOtlpPayload,
  newExperimentId,
  postOtlpTraces,
  resolveDatasetId,
  type ExperimentItemResult,
} from "../experiments.js";
import { boundedFetch } from "../guardrails.js";
import { show } from "../hitl.js";
import { compileChat } from "../langfuse-client.js";
import { INPUT_LIMITS, safeJson, safeRecord, timestamp } from "../schemas.js";
import { redactSecrets } from "../security.js";
import { describeErrorSync, errorResult, mapWithConcurrency, okResult, resolveTimeRange } from "../utils.js";
import { datasetItemFromTrace, fetchExperiments, fetchTrace, supportsExperiments } from "../v4-read.js";
import { SERVER_NAME } from "../version.js";
import { TRACE_LOOKBACK_HOURS, type ToolContext } from "./context.js";

export function registerDatasetsTools(t: ToolContext): void {
  const { registry, config, registerTool } = t;

  registerTool(
    "list-datasets",
    "read",
    "List evaluation datasets stored in Langfuse.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      limit: z.coerce.number().int().min(1).max(100).default(25).describe("Maximum number of results to return."),
      page: z.coerce.number().int().min(1).default(1).describe("Page number, starting at 1."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.breaker.execute(() =>
          ctx.api.datasetsList({
            limit: args.limit,
            page: args.page,
          })
        );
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
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      datasetName: z.string().max(INPUT_LIMITS.name).min(1).describe("Exact name of the Langfuse dataset."),
      fromStartTime: timestamp()
        .optional()
        .describe("Earliest experiment start to include (Langfuse v4 requires a bound; default 90 days)."),
      limit: z.coerce.number().int().min(1).max(100).default(20).describe("Maximum number of results to return."),
      cursor: z.string().max(INPUT_LIMITS.cursor).optional().describe("Langfuse v4 pagination cursor from a previous call."),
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
            ctx.api.datasetsGetRuns({
              // The generated SDK client interpolates path params unencoded.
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
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      traceId: z.string().max(INPUT_LIMITS.id).min(1).describe("ID of the trace to copy into the dataset."),
      datasetName: z.string().max(INPUT_LIMITS.name).min(1).describe("Exact name of the existing dataset to add the item to."),
      expectedOutput: safeJson().optional().describe("Correct output for this case. Defaults to the trace's own output."),
      metadata: safeRecord().optional().describe("Extra metadata to store on the dataset item."),
      fromTimestamp: timestamp()
        .optional()
        .describe("Trace lookup window start (Langfuse v4; default 30 days back)."),
      toTimestamp: timestamp().optional().describe("End of the time window (ISO 8601). Defaults to now."),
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
        const item = await ctx.breaker.execute(() =>
          ctx.api.datasetItemsCreate({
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
          })
        );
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
    },
    {
      approval: {
        target: (a) => `${a.project ?? registry.defaultProjectName}:${a.datasetName}:${a.traceId}`,
        targetDoc: "'<project>:<datasetName>:<traceId>'",
        confirm: (a) => a.datasetName,
        summary: (a) => `Add trace ${show(a.traceId)} to dataset ${show(a.datasetName)}.`,
      },
    }
  );

  registerTool(
    "run-dataset-experiment",
    "write",
    "Automation: run a Langfuse prompt version against items in a dataset via the Langfuse AI Gateway and record the results as a Langfuse experiment (OTel experiment spans on Langfuse v4, dataset-run-items on v3).",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      datasetName: z.string().max(INPUT_LIMITS.name).min(1).describe("Target Langfuse dataset name."),
      promptName: z.string().max(INPUT_LIMITS.name).min(1).describe("Langfuse prompt name to evaluate."),
      promptLabel: z.string().max(INPUT_LIMITS.label).optional().describe("Prompt label (e.g. 'staging' or 'production')."),
      model: z
        .string().max(INPUT_LIMITS.name)
        .min(1)
        .describe("AI Gateway model ID (e.g. 'openai:gpt-4o-mini' or 'route:default')."),
      runName: z
        .string().max(INPUT_LIMITS.name)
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
          ctx.breaker.execute(() =>
            ctx.api.datasetItemsList({
              datasetName: args.datasetName,
              limit: args.maxItems,
              page: 1,
            })
          ),
          ctx.breaker.execute(() =>
            ctx.prompts.get(args.promptName, {
              label: args.promptLabel ?? config.defaultPromptLabel,
              cacheTtlSeconds: config.promptCacheTtlSeconds,
            })
          ) as Promise<ChatPromptClient | TextPromptClient>,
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
              vars.input = typeof item.input === "string" ? item.input : JSON.stringify(item.input);
            }

            const messages =
              prompt.type === "chat"
                ? compileChat(prompt as ChatPromptClient, vars)
                : [{ role: "user", content: (prompt as TextPromptClient).compile(vars) }];

            // A failed call is an experiment result too: it is recorded with its
            // error instead of being dropped or aborting the other items.
            let output: string | undefined;
            let error: string | undefined;
            let usage: ExperimentItemResult["usage"];
            try {
              const gwRes = await boundedFetch(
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
              if (gwRes.ok) {
                const completion = (await gwRes.json()) as {
                  choices?: Array<{ message?: { content?: string } }>;
                  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
                };
                output = completion.choices?.[0]?.message?.content ?? "";
                usage = {
                  promptTokens: completion.usage?.prompt_tokens,
                  completionTokens: completion.usage?.completion_tokens,
                  totalTokens: completion.usage?.total_tokens,
                };
              } else {
                error = `HTTP ${gwRes.status}: ${redactSecrets((await gwRes.text()).slice(0, 500))}`;
              }
            } catch (e) {
              error = `Gateway call failed: ${redactSecrets(describeErrorSync(e)).slice(0, 500)}`;
            }

            const record: ExperimentItemResult = {
              datasetItemId: item.id,
              input: item.input,
              expectedOutput: item.expectedOutput ?? undefined,
              output,
              error,
              model: args.model,
              messages,
              startTimeMs: startedAt,
              endTimeMs: Date.now(),
              usage,
            };
            return record;
          }
        );

        const promptMeta = { promptName: prompt.name, promptVersion: prompt.version, model: args.model };
        let ingestion: Record<string, unknown> = { mode: "none", reason: "no dataset items" };
        const traceIdByItem = new Map<string, string>();

        const linkRunItem = (datasetItemId: string, traceId: string) =>
          ctx.breaker.execute(() =>
            ctx.api.datasetRunItemsCreate({ runName: args.runName, datasetItemId, traceId, metadata: promptMeta })
          );

        // Legacy path (Langfuse v3): trace via ingestion API + POST /dataset-run-items.
        const legacyLink = async () => {
          for (const r of results) {
            const traceId = await ctx.breaker.execute(() => ctx.api.createTrace({
              name: `experiment:${args.runName}`,
              input: r.input,
              output: r.output,
              metadata: {
                datasetName: args.datasetName,
                datasetItemId: r.datasetItemId,
                ...promptMeta,
                ...(r.error ? { error: r.error } : {}),
              },
            }));
            await linkRunItem(r.datasetItemId, traceId);
            traceIdByItem.set(r.datasetItemId, traceId);
          }
          return { mode: "v1-dataset-run-items", runName: args.runName };
        };

        if (results.length > 0) {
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
                results,
                SERVER_NAME
              );
              await ctx.breaker.execute(() => postOtlpTraces(ctx, payload));
              for (const t of traces) traceIdByItem.set(t.datasetItemId, t.traceId);
              if (await supportsExperiments(registry, ctx, datasetId)) {
                ingestion = { mode: "otel-experiment", experimentId, datasetId, environment: "experiment" };
              } else {
                // Langfuse v3 takes the spans but ignores the experiment attributes,
                // so the run exists only once its items are linked.
                for (const t of traces) await linkRunItem(t.datasetItemId, t.traceId);
                ingestion = { mode: "otel-dataset-run-items", runName: args.runName, datasetId };
              }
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
        return okResult({
          project: ctx.name,
          datasetName: args.datasetName,
          runName: args.runName,
          promptName: prompt.name,
          promptVersion: prompt.version,
          model: args.model,
          evaluatedItems: results.length,
          failedItems: results.filter((r) => r.error !== undefined).length,
          ingestion,
          results: results.map((r) => ({
            datasetItemId: r.datasetItemId,
            status: r.error === undefined ? "ok" : "error",
            latencyMs: r.endTimeMs - r.startTimeMs,
            ...(r.error === undefined ? { outputPreview: (r.output as string).slice(0, 240) } : { error: r.error }),
            traceId: traceIdByItem.get(r.datasetItemId),
          })),
        });
      } catch (error) {
        return errorResult("Failed to run dataset experiment", error);
      }
    },
    {
      timeoutMultiplier: 5,
      approval: {
        target: (a) => `${a.project ?? registry.defaultProjectName}:${a.datasetName}:${a.runName}`,
        targetDoc: "'<project>:<datasetName>:<runName>'",
        confirm: (a) => a.runName,
        summary: (a) =>
          `Run experiment ${show(a.runName)}: prompt ${show(a.promptName)} on up to ${a.maxItems} item(s) ` +
          `of dataset ${show(a.datasetName)} with model ${show(a.model)} (uses paid model calls).`,
      },
    }
  );
}
