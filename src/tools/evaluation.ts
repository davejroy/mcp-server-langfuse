/**
 * Toolset: evaluation.
 */

import type { ToolContext } from "./context.js";
import { errorResult, okResult, resolveTimeRange } from "../utils.js";
import { fetchScores } from "../v4-read.js";
import { z } from "zod";

export function registerEvaluationTools(t: ToolContext): void {
  const { registry, registerTool } = t;

  registerTool(
    "create-score",
    "write",
    "Attach a NUMERIC, CATEGORICAL, or BOOLEAN evaluation score to a Langfuse trace or observation.",
    {
      project: z.string().optional(),
      traceId: z.string().min(1),
      name: z.string().min(1),
      value: z.union([z.number(), z.string()]),
      dataType: z.enum(["NUMERIC", "CATEGORICAL", "BOOLEAN"]).optional(),
      observationId: z.string().optional(),
      configId: z.string().optional(),
      comment: z.string().optional(),
      id: z.string().optional(),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.call((o) => ctx.client.api.scores.create([{
            id: args.id,
            traceId: args.traceId,
            observationId: args.observationId,
            name: args.name,
            value: args.value,
            dataType: args.dataType,
            configId: args.configId,
            comment: args.comment,
          }], o));
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to create score", error);
      }
    }
  );

  registerTool(
    "list-scores",
    "read",
    "List evaluation scores in Langfuse within a bounded time window (Scores API v3 on Langfuse v4, legacy fallback on v3).",
    {
      project: z.string().optional(),
      fromTimestamp: z.string().optional(),
      toTimestamp: z.string().optional(),
      name: z.string().optional(),
      source: z.enum(["API", "EVAL", "ANNOTATION"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      cursor: z.string().optional().describe("Langfuse v4 pagination cursor from a previous call."),
      page: z.coerce.number().int().min(1).default(1).describe("Legacy (Langfuse v3) page number."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const range = resolveTimeRange(args.fromTimestamp, args.toTimestamp, 24 * 7);
        const res = await fetchScores(
          registry,
          ctx,
          { range, name: args.name, source: args.source },
          {
            maxRows: args.limit,
            cursor: args.cursor,
            fallback: async () => {
              const legacy = await ctx.legacy.scoreGet({
                fromTimestamp: range.fromTimestamp,
                toTimestamp: range.toTimestamp,
                name: args.name,
                source: args.source,
                limit: args.limit,
                page: args.page,
              });
              return {
                data: legacy.data as unknown as Array<Record<string, unknown>>,
                meta: legacy.meta,
              };
            },
          }
        );
        return okResult({
          project: ctx.name,
          apiVersion: res.apiVersion,
          timeRange: range,
          data: res.data,
          meta: res.apiVersion === "v1-fallback" ? res.meta : { cursor: res.cursor ?? null },
        });
      } catch (error) {
        return errorResult("Failed to list scores", error);
      }
    }
  );

  registerTool(
    "list-score-configs",
    "read",
    "List defined ScoreConfig schemas in Langfuse so evaluators enforce consistent score names and bounds.",
    {
      project: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      page: z.coerce.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.call((o) => ctx.client.api.scoreConfigs.get({
            limit: args.limit,
            page: args.page,
          }, o));
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to list score configs", error);
      }
    }
  );

  registerTool(
    "list-annotation-queues",
    "read",
    "List Langfuse annotation queues (human review queues) with the score configs each one collects.",
    {
      project: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      page: z.coerce.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.call((o) =>
          ctx.client.api.annotationQueues.listQueues({ limit: args.limit, page: args.page }, o)
        );
        return okResult({ project: ctx.name, queues: res.data, meta: res.meta });
      } catch (error) {
        return errorResult("Failed to list annotation queues", error);
      }
    }
  );

  registerTool(
    "add-to-annotation-queue",
    "write",
    "Send a trace, observation or session to a Langfuse annotation queue for human review (for example a finding from detect-agent-anomalies or scan-traces-for-policy-violations).",
    {
      project: z.string().optional(),
      queueId: z.string().min(1).describe("Annotation queue ID (see list-annotation-queues)."),
      objectId: z.string().min(1).describe("ID of the trace, observation or session."),
      objectType: z.enum(["TRACE", "OBSERVATION", "SESSION"]).default("TRACE"),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const item = await ctx.call((o) =>
          ctx.client.api.annotationQueues.createQueueItem(
            args.queueId,
            { objectId: args.objectId, objectType: args.objectType },
            o
          )
        );
        return okResult({
          project: ctx.name,
          message: `Queued ${args.objectType.toLowerCase()} '${args.objectId}' for human review.`,
          item,
        });
      } catch (error) {
        return errorResult("Failed to add item to annotation queue", error);
      }
    }
  );

  registerTool(
    "add-comment",
    "write",
    "Attach a comment to a Langfuse trace, observation, session or prompt, visible to reviewers in the Langfuse UI.",
    {
      project: z.string().optional(),
      objectType: z.enum(["TRACE", "OBSERVATION", "SESSION", "PROMPT"]),
      objectId: z.string().min(1).describe("ID of the object to comment on."),
      content: z.string().min(1).max(5000).describe("Comment text (Markdown)."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const projects = await ctx.call((o) => ctx.client.api.projects.get({}, o));
        const projectId = projects.data[0]?.id;
        if (!projectId) {
          return errorResult("Failed to add comment", "Could not resolve the Langfuse project ID for these API keys.");
        }
        const res = await ctx.call((o) =>
          ctx.client.api.comments.create(
            { projectId, objectType: args.objectType, objectId: args.objectId, content: args.content },
            o
          )
        );
        return okResult({ project: ctx.name, commentId: res.id, objectType: args.objectType, objectId: args.objectId });
      } catch (error) {
        return errorResult("Failed to add comment", error);
      }
    }
  );
}
