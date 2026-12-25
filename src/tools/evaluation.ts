/** Toolset: evaluation. */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { show } from "../hitl.js";
import { INPUT_LIMITS, timestamp } from "../schemas.js";
import { errorResult, okResult, resolveTimeRange } from "../utils.js";
import { fetchScores } from "../v4-read.js";
import { type ToolContext } from "./context.js";

/** The parts of a Langfuse score config that decide whether a value is valid. */
interface ScoreRules {
  dataType: string;
  isArchived?: boolean;
  minValue?: number | null;
  maxValue?: number | null;
  categories?: Array<{ label: string }> | null;
}

/** Why Langfuse would drop this score, or undefined when it is fine. */
export function scoreProblem(
  score: { value: number | string; dataType?: string },
  config?: ScoreRules
): string | undefined {
  const { value } = score;
  if (config?.isArchived) return "The score config is archived.";
  if (config && score.dataType && score.dataType !== config.dataType) {
    return `dataType is ${score.dataType}, but the score config is ${config.dataType}.`;
  }
  const dataType = score.dataType ?? config?.dataType;
  if (dataType === "BOOLEAN" && value !== 0 && value !== 1) return "A BOOLEAN score must be the number 0 or 1.";
  if (dataType === "NUMERIC" && typeof value !== "number") return "A NUMERIC score must be a number.";
  if (dataType === "CATEGORICAL" && typeof value !== "string") return "A CATEGORICAL score must be a string.";
  if (!config) return undefined;
  if (typeof value === "number" && dataType === "NUMERIC") {
    if (typeof config.maxValue === "number" && value > config.maxValue) {
      return `${value} is above the score config's maximum of ${config.maxValue}.`;
    }
    if (typeof config.minValue === "number" && value < config.minValue) {
      return `${value} is below the score config's minimum of ${config.minValue}.`;
    }
  }
  if (dataType === "CATEGORICAL" && config.categories && !config.categories.some((c) => c.label === value)) {
    return `The score config allows these categories: ${config.categories.map((c) => c.label).join(", ")}.`;
  }
  return undefined;
}

export function registerEvaluationTools(t: ToolContext): void {
  const { registry, registerTool } = t;

  registerTool(
    "create-score",
    "write",
    "Attach a NUMERIC, CATEGORICAL, or BOOLEAN evaluation score to a Langfuse trace or observation.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      traceId: z.string().max(INPUT_LIMITS.id).min(1).describe("ID of the trace to score."),
      name: z.string().max(INPUT_LIMITS.name).min(1).describe("Score name, e.g. 'accuracy'. Use the score config's name when one exists."),
      value: z.union([z.number(), z.string().max(1024)]).describe("Number for NUMERIC, 0 or 1 for BOOLEAN, category label for CATEGORICAL."),
      dataType: z.enum(["NUMERIC", "CATEGORICAL", "BOOLEAN"]).optional().describe("Score type. Omit to infer it from the value or the score config."),
      observationId: z.string().max(INPUT_LIMITS.id).optional().describe("Score this observation of the trace instead of the whole trace."),
      configId: z.string().max(INPUT_LIMITS.id).optional().describe("Score config to validate against (see list-score-configs)."),
      comment: z.string().max(INPUT_LIMITS.comment).optional().describe("Reason for the score, shown in Langfuse."),
      id: z.string().max(INPUT_LIMITS.id).optional().describe("Your own score ID. Sending the same ID again updates that score."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        // Langfuse validates scores after it has answered "Accepted" and drops
        // the bad ones without a word, so the same rules are checked first.
        const { configId } = args;
        const scoreConfig = configId
          ? await ctx.breaker.execute(() => ctx.api.scoreConfigsGetById(configId))
          : undefined;
        const problem = scoreProblem(args, scoreConfig);
        if (problem) return errorResult("Score not written", problem);

        const id = args.id ?? randomUUID();
        const res = await ctx.breaker.execute(() =>
          ctx.api.scoreCreate({
            id,
            traceId: args.traceId,
            observationId: args.observationId,
            name: args.name,
            value: args.value,
            dataType: args.dataType,
            configId: args.configId,
            comment: args.comment,
          })
        );
        return okResult({
          project: ctx.name,
          id,
          status: "accepted",
          note: "Langfuse stores scores asynchronously; list-scores shows it after a few seconds.",
          response: res,
        });
      } catch (error) {
        return errorResult("Failed to create score", error);
      }
    },
    {
      approval: {
        target: (a) => `${a.project ?? registry.defaultProjectName}:${a.traceId}:${a.name}`,
        targetDoc: "'<project>:<traceId>:<scoreName>'",
        confirm: (a) => a.name,
        summary: (a) => `Write score ${show(a.name)} = ${show(a.value)} on trace ${show(a.traceId)}.`,
      },
    }
  );

  registerTool(
    "list-scores",
    "read",
    "List evaluation scores in Langfuse within a bounded time window (Scores API v3 on Langfuse v4, legacy fallback on v3).",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      fromTimestamp: timestamp().optional().describe("Start of the time window (ISO 8601)."),
      toTimestamp: timestamp().optional().describe("End of the time window (ISO 8601). Defaults to now."),
      name: z.string().max(INPUT_LIMITS.name).optional().describe("Only scores with this name."),
      source: z.enum(["API", "EVAL", "ANNOTATION"]).optional().describe("Only scores from the API, from an evaluator (EVAL) or from a person (ANNOTATION)."),
      limit: z.coerce.number().int().min(1).max(100).default(25).describe("Maximum number of results to return."),
      cursor: z.string().max(INPUT_LIMITS.cursor).optional().describe("Langfuse v4 pagination cursor from a previous call."),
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
              const legacy = await ctx.api.scoreV2Get({
                fromTimestamp: range.fromTimestamp,
                toTimestamp: range.toTimestamp,
                name: args.name,
                source: args.source,
                limit: args.limit,
                page: args.page,
              });
              return {
                data: legacy.data,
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
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      limit: z.coerce.number().int().min(1).max(100).default(50).describe("Maximum number of results to return."),
      page: z.coerce.number().int().min(1).default(1).describe("Page number, starting at 1."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.breaker.execute(() =>
          ctx.api.scoreConfigsGet({
            limit: args.limit,
            page: args.page,
          })
        );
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
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      limit: z.coerce.number().int().min(1).max(100).default(50).describe("Maximum number of results to return."),
      page: z.coerce.number().int().min(1).default(1).describe("Page number, starting at 1."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const res = await ctx.breaker.execute(() =>
          ctx.api.annotationQueuesList({ limit: args.limit, page: args.page })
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
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      queueId: z.string().min(1).max(INPUT_LIMITS.id).describe("Annotation queue ID (see list-annotation-queues)."),
      objectId: z.string().min(1).max(INPUT_LIMITS.id).describe("ID of the trace, observation or session."),
      objectType: z.enum(["TRACE", "OBSERVATION", "SESSION"]).default("TRACE").describe("What objectId refers to."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const item = await ctx.breaker.execute(() =>
          ctx.api.annotationQueueItemCreate(args.queueId, {
            objectId: args.objectId,
            objectType: args.objectType,
          })
        );
        return okResult({ project: ctx.name, item });
      } catch (error) {
        return errorResult("Failed to add item to annotation queue", error);
      }
    },
    {
      approval: {
        target: (a) => `${a.project ?? registry.defaultProjectName}:${a.queueId}:${a.objectId}`,
        targetDoc: "'<project>:<queueId>:<objectId>'",
        confirm: (a) => a.queueId,
        summary: (a) =>
          `Add ${a.objectType.toLowerCase()} ${show(a.objectId)} to annotation queue ${show(a.queueId)}.`,
      },
    }
  );

  registerTool(
    "add-comment",
    "write",
    "Attach a comment to a Langfuse trace, observation, session or prompt, visible to reviewers in the Langfuse UI.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      objectType: z.enum(["TRACE", "OBSERVATION", "SESSION", "PROMPT"]).describe("What objectId refers to."),
      objectId: z.string().min(1).max(INPUT_LIMITS.id).describe("ID of the object to comment on."),
      content: z.string().min(1).max(5000).describe("Comment text (Markdown)."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const projects = await ctx.breaker.execute(() => ctx.api.projectsGet());
        const projectId = projects.data[0]?.id;
        if (!projectId) {
          return errorResult("Failed to add comment", "Could not resolve the Langfuse project ID for these API keys.");
        }
        const res = await ctx.breaker.execute(() =>
          ctx.api.commentsCreate({
            projectId,
            objectType: args.objectType,
            objectId: args.objectId,
            content: args.content,
          })
        );
        return okResult({
          project: ctx.name,
          commentId: res.id,
          objectType: args.objectType,
          objectId: args.objectId,
        });
      } catch (error) {
        return errorResult("Failed to add comment", error);
      }
    },
    {
      approval: {
        target: (a) => `${a.project ?? registry.defaultProjectName}:${a.objectType}:${a.objectId}`,
        targetDoc: "'<project>:<OBJECT_TYPE>:<objectId>'",
        confirm: (a) => a.objectId,
        summary: (a) =>
          `Comment on ${a.objectType.toLowerCase()} ${show(a.objectId)}.\nText: ${show(a.content, 500)}`,
      },
    }
  );
}
