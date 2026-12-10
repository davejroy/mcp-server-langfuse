import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ListPromptsRequestSchema,
  ListPromptsRequest,
  ListPromptsResult,
  GetPromptRequestSchema,
  GetPromptRequest,
  GetPromptResult,
} from "@modelcontextprotocol/sdk/types.js";
import { ChatPromptClient, Langfuse, TextPromptClient } from "langfuse";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import {
  errorResult,
  extractVariables,
  lintPromptTemplate,
  mapWithConcurrency,
  okResult,
  resolveTimeRange,
} from "./utils.js";

export const SERVER_NAME = "mcp-server-langfuse";
export const SERVER_VERSION = "2.0.0";

/**
 * Creates a configured Langfuse MCP server instance with full prompt lifecycle,
 * observability, evaluation scoring, dataset automation, AI Gateway checks,
 * and health audit tools.
 *
 * Stateless HTTP requests should invoke this factory per request so concurrent
 * ChatGPT, Codex, and Claude Code clients remain isolated.
 */
export function createLangfuseMcpServer(
  langfuse: Langfuse,
  config: ServerConfig
): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        prompts: {},
      },
    }
  );

  // ---------------------------------------------------------------------------
  // MCP Native Prompts Protocol Handlers (prompts/list & prompts/get)
  // ---------------------------------------------------------------------------

  /**
   * Lists available prompts with bounded concurrency and SDK caching enabled,
   * eliminating the N+1 uncached request storm against self-hosted Langfuse.
   */
  async function listPromptsHandler(
    request: ListPromptsRequest,
    overrides?: { label?: string; tag?: string; name?: string }
  ): Promise<ListPromptsResult> {
    const cursor = request.params?.cursor;
    const page = cursor ? Number(cursor) : 1;
    if (cursor !== undefined && (!Number.isInteger(page) || page < 1)) {
      throw new Error("Cursor must be a positive integer page number.");
    }

    const label = overrides?.label ?? config.defaultPromptLabel;
    const res = await langfuse.api.promptsList({
      limit: 50,
      page,
      label: label || undefined,
      tag: overrides?.tag,
      name: overrides?.name,
    });

    const prompts = await mapWithConcurrency(
      res.data,
      config.maxConcurrency,
      async (meta) => {
        try {
          const prompt = await langfuse.getPrompt(meta.name, undefined, {
            label: label || undefined,
            cacheTtlSeconds: config.promptCacheTtlSeconds,
          });
          const serialized =
            typeof prompt.prompt === "string"
              ? prompt.prompt
              : JSON.stringify(prompt.prompt);
          const variables = extractVariables(serialized);
          return {
            name: meta.name,
            description: `v${prompt.version} (${prompt.type}) | labels: ${meta.labels.join(", ") || "none"}${meta.tags.length ? ` | tags: ${meta.tags.join(", ")}` : ""}`,
            arguments: variables.map((v) => ({
              name: v,
              required: false,
            })),
          };
        } catch (err) {
          console.error(
            `[mcp-server-langfuse] Skipping prompt metadata enrichment for "${meta.name}":`,
            err
          );
          return {
            name: meta.name,
            description: `labels: ${meta.labels.join(", ") || "none"}`,
            arguments: [],
          };
        }
      }
    );

    return {
      prompts,
      nextCursor:
        res.meta.totalPages > page ? String(page + 1) : undefined,
    };
  }

  /**
   * Retrieves and compiles a single Langfuse prompt (chat or text) in a single
   * API/cache round-trip without swallowing authentication or network errors.
   */
  async function getPromptHandler(
    request: GetPromptRequest,
    overrides?: { label?: string; version?: number }
  ): Promise<{
    mcpResult: GetPromptResult;
    metadata: {
      name: string;
      version: number;
      type: string;
      labels: string[];
      tags: string[];
      config: unknown;
      lintWarnings: string[];
    };
  }> {
    const promptName = request.params.name;
    const args = request.params.arguments ?? {};

    const prompt = (await langfuse.getPrompt(
      promptName,
      overrides?.version,
      {
        label:
          overrides?.version !== undefined
            ? undefined
            : overrides?.label ?? config.defaultPromptLabel,
        cacheTtlSeconds: config.promptCacheTtlSeconds,
      }
    )) as ChatPromptClient | TextPromptClient;

    const rawSerialized =
      typeof prompt.prompt === "string"
        ? prompt.prompt
        : JSON.stringify(prompt.prompt);
    const lint = lintPromptTemplate(rawSerialized);

    let messages: GetPromptResult["messages"];
    if (prompt.type === "chat") {
      const compiled = (prompt as ChatPromptClient).compile(args);
      messages = compiled.map((msg) => ({
        role: ["ai", "assistant"].includes(msg.role) ? "assistant" : "user",
        content: {
          type: "text" as const,
          text:
            msg.role === "system"
              ? `[system]\n${msg.content}`
              : msg.content,
        },
      }));
    } else {
      const compiled = (prompt as TextPromptClient).compile(args);
      messages = [
        {
          role: "user",
          content: { type: "text", text: compiled },
        },
      ];
    }

    return {
      mcpResult: { messages },
      metadata: {
        name: prompt.name,
        version: prompt.version,
        type: prompt.type,
        labels: prompt.labels,
        tags: prompt.tags,
        config: prompt.config,
        lintWarnings: lint.warnings,
      },
    };
  }

  server.server.setRequestHandler(ListPromptsRequestSchema, (req) =>
    listPromptsHandler(req)
  );
  server.server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const { mcpResult } = await getPromptHandler(req);
    return mcpResult;
  });

  // ---------------------------------------------------------------------------
  // 1. Prompt Management Tools (Read, Write, Promote)
  // ---------------------------------------------------------------------------

  server.tool(
    "get-prompts",
    "List prompts stored in Langfuse with optional label, tag, name, and pagination filters.",
    {
      cursor: z
        .string()
        .optional()
        .describe("Pagination cursor (page number string, e.g. '2')."),
      label: z
        .string()
        .optional()
        .describe(
          `Filter by prompt label (defaults to '${config.defaultPromptLabel}'; pass empty string for all).`
        ),
      tag: z.string().optional().describe("Filter prompts by tag."),
      name: z.string().optional().describe("Filter prompts by exact name."),
    },
    async (args) => {
      try {
        const res = await listPromptsHandler(
          { method: "prompts/list", params: { cursor: args.cursor } },
          { label: args.label, tag: args.tag, name: args.name }
        );
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to list prompts", error);
      }
    }
  );

  server.tool(
    "get-prompt",
    "Fetch and compile a Langfuse prompt by name, optionally specifying a label, version, and template variables. Also returns prompt config and template lint warnings.",
    {
      name: z.string().describe("Exact name of the prompt in Langfuse."),
      label: z
        .string()
        .optional()
        .describe("Prompt label to fetch (e.g. 'production', 'staging', 'latest')."),
      version: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Specific numeric prompt version (overrides label)."),
      arguments: z
        .record(z.string())
        .optional()
        .describe('Template variables as key-value pairs, e.g. {"alert_id": "123"}.'),
    },
    async (args) => {
      try {
        const { mcpResult, metadata } = await getPromptHandler(
          {
            method: "prompts/get",
            params: { name: args.name, arguments: args.arguments },
          },
          { label: args.label, version: args.version }
        );
        return okResult({ ...mcpResult, metadata });
      } catch (error) {
        return errorResult(`Failed to fetch prompt '${args.name}'`, error);
      }
    }
  );

  server.tool(
    "create-prompt",
    "Create a new versioned text or chat prompt in Langfuse with optional labels, tags, model config, and commit message.",
    {
      name: z.string().min(1).describe("Prompt name."),
      type: z.enum(["text", "chat"]).describe("Prompt format: 'text' or 'chat'."),
      textPrompt: z
        .string()
        .optional()
        .describe("Prompt body when type is 'text'."),
      chatPrompt: z
        .array(
          z.object({
            role: z.string().describe("Message role (system, user, assistant)."),
            content: z.string().describe("Message content."),
          })
        )
        .optional()
        .describe("Ordered message array when type is 'chat'."),
      labels: z
        .array(z.string())
        .optional()
        .describe("Labels to attach (e.g. ['staging'] or ['production'])."),
      tags: z.array(z.string()).optional().describe("Tags for grouping prompts."),
      config: z
        .record(z.unknown())
        .optional()
        .describe("Optional model configuration (model, temperature, max_tokens)."),
      commitMessage: z
        .string()
        .optional()
        .describe("Commit message describing this prompt revision."),
    },
    async (args) => {
      try {
        if (args.type === "text") {
          if (!args.textPrompt) {
            return errorResult(
              "Invalid create-prompt payload",
              "textPrompt is required when type is 'text'."
            );
          }
          const lint = lintPromptTemplate(args.textPrompt);
          const created = await langfuse.api.promptsCreate({
            type: "text",
            name: args.name,
            prompt: args.textPrompt,
            labels: args.labels,
            tags: args.tags,
            config: args.config,
            commitMessage: args.commitMessage,
          });
          return okResult({ prompt: created, lint });
        }

        if (!args.chatPrompt || args.chatPrompt.length === 0) {
          return errorResult(
            "Invalid create-prompt payload",
            "chatPrompt with at least one message is required when type is 'chat'."
          );
        }
        const lint = lintPromptTemplate(JSON.stringify(args.chatPrompt));
        const created = await langfuse.api.promptsCreate({
          type: "chat",
          name: args.name,
          prompt: args.chatPrompt,
          labels: args.labels,
          tags: args.tags,
          config: args.config,
          commitMessage: args.commitMessage,
        });
        return okResult({ prompt: created, lint });
      } catch (error) {
        return errorResult(`Failed to create prompt '${args.name}'`, error);
      }
    }
  );

  server.tool(
    "promote-prompt-label",
    "Promote or rollback a specific Langfuse prompt version by assigning labels (such as 'production' or 'staging') without a code deploy.",
    {
      name: z.string().min(1).describe("Prompt name."),
      version: z.number().int().positive().describe("Target version number."),
      newLabels: z
        .array(z.string().min(1))
        .min(1)
        .describe("Labels to assign to this version (e.g. ['production'])."),
    },
    async (args) => {
      try {
        const updated = await langfuse.api.promptVersionUpdate(
          args.name,
          args.version,
          { newLabels: args.newLabels }
        );
        return okResult({
          message: `Updated labels on '${args.name}' v${args.version}.`,
          prompt: updated,
        });
      } catch (error) {
        return errorResult(
          `Failed to update labels for '${args.name}' v${args.version}`,
          error
        );
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 2. Observability Tools (Traces, Observations, Sessions, Daily Metrics)
  // ---------------------------------------------------------------------------

  server.tool(
    "list-traces",
    "Query Langfuse traces within a bounded time window (defaults to last 24h) filtered by name, userId, sessionId, or tags.",
    {
      fromTimestamp: z
        .string()
        .optional()
        .describe("ISO-8601 start timestamp (defaults to 24h ago)."),
      toTimestamp: z
        .string()
        .optional()
        .describe("ISO-8601 end timestamp (defaults to now)."),
      name: z.string().optional().describe("Filter by trace name."),
      userId: z.string().optional().describe("Filter by user ID."),
      sessionId: z.string().optional().describe("Filter by session ID."),
      tags: z.array(z.string()).optional().describe("Filter by trace tags."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(20)
        .describe("Maximum traces per page (1-100)."),
      page: z.number().int().min(1).default(1).describe("Page number."),
    },
    async (args) => {
      try {
        const range = resolveTimeRange(args.fromTimestamp, args.toTimestamp, 24);
        const res = await langfuse.api.traceList({
          fromTimestamp: range.fromTimestamp,
          toTimestamp: range.toTimestamp,
          name: args.name,
          userId: args.userId,
          sessionId: args.sessionId,
          tags: args.tags,
          limit: args.limit,
          page: args.page,
        });
        return okResult({ timeRange: range, ...res });
      } catch (error) {
        return errorResult("Failed to list traces", error);
      }
    }
  );

  server.tool(
    "get-trace",
    "Retrieve full details of a single Langfuse trace by ID, including nested observations, latency, cost, and scores.",
    {
      traceId: z.string().min(1).describe("Langfuse trace ID."),
    },
    async (args) => {
      try {
        const trace = await langfuse.api.traceGet(args.traceId);
        return okResult(trace);
      } catch (error) {
        return errorResult(`Failed to fetch trace '${args.traceId}'`, error);
      }
    }
  );

  server.tool(
    "list-observations",
    "Query Langfuse observations (GENERATION, SPAN, EVENT) within a bounded time window to inspect LLM calls, tool executions, and errors.",
    {
      fromStartTime: z
        .string()
        .optional()
        .describe("ISO-8601 start time (defaults to 24h ago)."),
      toStartTime: z
        .string()
        .optional()
        .describe("ISO-8601 end time (defaults to now)."),
      traceId: z.string().optional().describe("Filter by parent trace ID."),
      name: z.string().optional().describe("Filter by observation name."),
      type: z
        .enum(["GENERATION", "SPAN", "EVENT"])
        .optional()
        .describe("Filter by observation type."),
      level: z
        .enum(["DEBUG", "DEFAULT", "WARNING", "ERROR"])
        .optional()
        .describe("Optional client-side filter by observation severity level."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(25)
        .describe("Maximum observations per page (1-100)."),
      page: z.number().int().min(1).default(1).describe("Page number."),
    },
    async (args) => {
      try {
        const range = resolveTimeRange(args.fromStartTime, args.toStartTime, 24);
        const res = await langfuse.api.observationsGetMany({
          fromStartTime: range.fromTimestamp,
          toStartTime: range.toTimestamp,
          traceId: args.traceId,
          name: args.name,
          type: args.type,
          limit: args.limit,
          page: args.page,
        });
        const filteredData = args.level
          ? res.data.filter((obs) => obs.level === args.level)
          : res.data;
        return okResult({
          timeRange: range,
          data: filteredData,
          meta: res.meta,
        });
      } catch (error) {
        return errorResult("Failed to list observations", error);
      }
    }
  );

  server.tool(
    "list-sessions",
    "List multi-turn agent or workflow sessions in Langfuse within a bounded time window.",
    {
      fromTimestamp: z
        .string()
        .optional()
        .describe("ISO-8601 start timestamp (defaults to 7 days ago)."),
      toTimestamp: z
        .string()
        .optional()
        .describe("ISO-8601 end timestamp (defaults to now)."),
      limit: z.number().int().min(1).max(100).default(20),
      page: z.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const range = resolveTimeRange(
          args.fromTimestamp,
          args.toTimestamp,
          24 * 7
        );
        const res = await langfuse.api.sessionsList({
          fromTimestamp: range.fromTimestamp,
          toTimestamp: range.toTimestamp,
          limit: args.limit,
          page: args.page,
        });
        return okResult({ timeRange: range, ...res });
      } catch (error) {
        return errorResult("Failed to list sessions", error);
      }
    }
  );

  server.tool(
    "get-session",
    "Fetch a specific Langfuse session and its associated traces by session ID.",
    {
      sessionId: z.string().min(1).describe("Langfuse session ID."),
    },
    async (args) => {
      try {
        const session = await langfuse.api.sessionsGet(args.sessionId);
        return okResult(session);
      } catch (error) {
        return errorResult(`Failed to fetch session '${args.sessionId}'`, error);
      }
    }
  );

  server.tool(
    "get-daily-metrics",
    "Retrieve aggregated daily cost, token usage, trace counts, and model breakdown via Langfuse's Metrics API.",
    {
      fromTimestamp: z
        .string()
        .optional()
        .describe("ISO-8601 start date (defaults to 7 days ago)."),
      toTimestamp: z
        .string()
        .optional()
        .describe("ISO-8601 end date (defaults to now)."),
      traceName: z.string().optional().describe("Filter by trace name."),
      userId: z.string().optional().describe("Filter by user ID."),
      tags: z.array(z.string()).optional().describe("Filter by trace tags."),
      limit: z.number().int().min(1).max(100).default(30),
      page: z.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const range = resolveTimeRange(
          args.fromTimestamp,
          args.toTimestamp,
          24 * 7
        );
        const res = await langfuse.api.metricsDaily({
          fromTimestamp: range.fromTimestamp,
          toTimestamp: range.toTimestamp,
          traceName: args.traceName,
          userId: args.userId,
          tags: args.tags,
          limit: args.limit,
          page: args.page,
        });
        return okResult({ timeRange: range, ...res });
      } catch (error) {
        return errorResult("Failed to fetch daily metrics", error);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Evaluation & Scoring Automation Tools
  // ---------------------------------------------------------------------------

  server.tool(
    "create-score",
    "Attach a NUMERIC, CATEGORICAL, or BOOLEAN evaluation score to a Langfuse trace or observation.",
    {
      traceId: z.string().min(1).describe("Target trace ID."),
      name: z.string().min(1).describe("Score name (e.g. 'accuracy', 'hallucination')."),
      value: z
        .union([z.number(), z.string()])
        .describe("Numeric value (for NUMERIC/BOOLEAN) or category label (for CATEGORICAL)."),
      dataType: z
        .enum(["NUMERIC", "CATEGORICAL", "BOOLEAN"])
        .optional()
        .describe("Score data type."),
      observationId: z
        .string()
        .optional()
        .describe("Optional observation ID to score a specific LLM or tool call."),
      configId: z
        .string()
        .optional()
        .describe("Optional Langfuse ScoreConfig ID for schema enforcement."),
      comment: z
        .string()
        .optional()
        .describe("Evaluation rationale or human annotation note."),
      id: z
        .string()
        .optional()
        .describe("Optional idempotency key to update an existing score."),
    },
    async (args) => {
      try {
        const res = await langfuse.api.scoreCreate({
          id: args.id,
          traceId: args.traceId,
          observationId: args.observationId,
          name: args.name,
          value: args.value,
          dataType: args.dataType,
          configId: args.configId,
          comment: args.comment,
        });
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to create score", error);
      }
    }
  );

  server.tool(
    "list-scores",
    "List evaluation scores in Langfuse within a bounded time window.",
    {
      fromTimestamp: z.string().optional().describe("ISO-8601 start timestamp (defaults to 7 days ago)."),
      toTimestamp: z.string().optional().describe("ISO-8601 end timestamp (defaults to now)."),
      name: z.string().optional().describe("Filter by score name."),
      source: z
        .enum(["API", "EVAL", "ANNOTATION"])
        .optional()
        .describe("Filter by score source."),
      limit: z.number().int().min(1).max(100).default(25),
      page: z.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const range = resolveTimeRange(
          args.fromTimestamp,
          args.toTimestamp,
          24 * 7
        );
        const res = await langfuse.api.scoreGet({
          fromTimestamp: range.fromTimestamp,
          toTimestamp: range.toTimestamp,
          name: args.name,
          source: args.source,
          limit: args.limit,
          page: args.page,
        });
        return okResult({ timeRange: range, ...res });
      } catch (error) {
        return errorResult("Failed to list scores", error);
      }
    }
  );

  server.tool(
    "list-score-configs",
    "List defined ScoreConfig schemas in Langfuse so evaluators enforce consistent score names and bounds.",
    {
      limit: z.number().int().min(1).max(100).default(50),
      page: z.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const res = await langfuse.api.scoreConfigsGet({
          limit: args.limit,
          page: args.page,
        });
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to list score configs", error);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Dataset & Regression Testing Automation Tools
  // ---------------------------------------------------------------------------

  server.tool(
    "list-datasets",
    "List evaluation datasets stored in Langfuse.",
    {
      limit: z.number().int().min(1).max(100).default(25),
      page: z.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const res = await langfuse.api.datasetsList({
          limit: args.limit,
          page: args.page,
        });
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to list datasets", error);
      }
    }
  );

  server.tool(
    "list-dataset-runs",
    "List experiment runs for a specific Langfuse dataset.",
    {
      datasetName: z.string().min(1).describe("Dataset name."),
      limit: z.number().int().min(1).max(100).default(20),
      page: z.number().int().min(1).default(1),
    },
    async (args) => {
      try {
        const res = await langfuse.api.datasetsGetRuns({
          datasetName: args.datasetName,
          limit: args.limit,
          page: args.page,
        });
        return okResult(res);
      } catch (error) {
        return errorResult(
          `Failed to list runs for dataset '${args.datasetName}'`,
          error
        );
      }
    }
  );

  server.tool(
    "promote-trace-to-dataset",
    "Automation: fetch a production trace by ID and save its input/output directly into a Langfuse dataset as a regression test item linked to sourceTraceId.",
    {
      traceId: z.string().min(1).describe("Source Langfuse trace ID."),
      datasetName: z.string().min(1).describe("Target Langfuse dataset name."),
      expectedOutput: z
        .unknown()
        .optional()
        .describe(
          "Optional corrected expected output; defaults to the trace's recorded output."
        ),
      metadata: z
        .record(z.unknown())
        .optional()
        .describe("Optional metadata to attach to the dataset item."),
    },
    async (args) => {
      try {
        const trace = await langfuse.api.traceGet(args.traceId);
        const item = await langfuse.api.datasetItemsCreate({
          datasetName: args.datasetName,
          input: trace.input,
          expectedOutput: args.expectedOutput ?? trace.output,
          sourceTraceId: trace.id,
          metadata: {
            promotedBy: SERVER_NAME,
            traceName: trace.name,
            traceTags: trace.tags,
            ...(args.metadata ?? {}),
          },
        });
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

  // ---------------------------------------------------------------------------
  // 5. Self-Hosted AI Gateway & Automated Health Audit Tools
  // ---------------------------------------------------------------------------

  server.tool(
    "check-ai-gateway",
    "Verify a self-hosted Langfuse AI Gateway endpoint (LANGFUSE_AI_GATEWAY_PUBLIC_URL), check TLS/public-host hygiene, and list models available to the configured gateway key.",
    {
      gatewayUrl: z
        .string()
        .url()
        .optional()
        .describe("Override LANGFUSE_AI_GATEWAY_PUBLIC_URL for this check."),
    },
    async (args) => {
      const targetUrl = (args.gatewayUrl ?? config.aiGatewayPublicUrl)?.replace(
        /\/+$/,
        ""
      );
      if (!targetUrl) {
        return errorResult(
          "AI Gateway URL not configured",
          "Set LANGFUSE_AI_GATEWAY_PUBLIC_URL (e.g. https://gateway.yourdomain.com) or pass gatewayUrl."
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
        const res = await fetch(`${targetUrl}/openai/v1/models`, {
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

  server.tool(
    "audit-langfuse-health",
    "Audit the deployed Langfuse instance against Langfuse manual best practices: checks API health, error observations, prompt label hygiene, AI Gateway URL readiness, and evaluation score coverage.",
    {
      lookbackHours: z
        .number()
        .int()
        .min(1)
        .max(168)
        .default(24)
        .describe("Hours of telemetry to inspect (1-168, default 24)."),
    },
    async (args) => {
      try {
        const range = resolveTimeRange(undefined, undefined, args.lookbackHours);

        const [health, projects, promptsRes, tracesRes, obsRes, scoreConfigsRes] =
          await Promise.all([
            langfuse.api.healthHealth().catch((e) => ({ status: "ERROR", error: String(e) })),
            langfuse.api.projectsGet().catch(() => ({ data: [] })),
            langfuse.api.promptsList({ limit: 50, page: 1 }).catch(() => ({ data: [], meta: { totalItems: 0 } })),
            langfuse.api.traceList({
              fromTimestamp: range.fromTimestamp,
              toTimestamp: range.toTimestamp,
              limit: 25,
              page: 1,
            }).catch(() => ({ data: [] })),
            langfuse.api.observationsGetMany({
              fromStartTime: range.fromTimestamp,
              toStartTime: range.toTimestamp,
              limit: 100,
              page: 1,
            }).catch(() => ({ data: [] })),
            langfuse.api.scoreConfigsGet({ limit: 50, page: 1 }).catch(() => ({ data: [] })),
          ]);

        const errorObservations = obsRes.data.filter(
          (o) => o.level === "ERROR"
        );
        const promptsWithoutProd = promptsRes.data
          .filter((p) => !p.labels.includes("production"))
          .map((p) => p.name);
        const tracesWithoutScores = tracesRes.data.filter(
          (t) => !t.scores || t.scores.length === 0
        ).length;
        const tracesWithoutTags = tracesRes.data.filter(
          (t) => !t.tags || t.tags.length === 0
        ).length;

        const recommendations: string[] = [];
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
            "LANGFUSE_AI_GATEWAY_PUBLIC_URL is not configured on this MCP server. Set it to your self-hosted AI Gateway HTTPS origin to enable check-ai-gateway diagnostics."
          );
        } else if (config.aiGatewayPublicUrl.includes("localhost")) {
          recommendations.push(
            "LANGFUSE_AI_GATEWAY_PUBLIC_URL points to localhost. Replace it with your public HTTPS gateway origin on KVM4 so remote agents can route through it."
          );
        }
        if (recommendations.length === 0) {
          recommendations.push(
            "Deployment telemetry, prompt labels, and scoring coverage look healthy across the sampled window."
          );
        }

        return okResult({
          baseUrl: config.langfuseBaseUrl,
          aiGatewayPublicUrl: config.aiGatewayPublicUrl ?? null,
          lookbackHours: args.lookbackHours,
          health,
          projects: projects.data,
          summary: {
            totalPromptsSampled: promptsRes.data.length,
            promptsMissingProductionLabel: promptsWithoutProd.length,
            recentTracesSampled: tracesRes.data.length,
            recentObservationsSampled: obsRes.data.length,
            recentErrorObservations: errorObservations.length,
            tracesWithoutScores,
            definedScoreConfigs: scoreConfigsRes.data.length,
          },
          recommendations,
        });
      } catch (error) {
        return errorResult("Failed to complete Langfuse health audit", error);
      }
    }
  );

  return server;
}
