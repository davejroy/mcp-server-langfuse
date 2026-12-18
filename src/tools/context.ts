/**
 * Shared context handed to every toolset module.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  GetPromptRequest,
  GetPromptResult,
  ListPromptsRequest,
  ListPromptsResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { z, ZodRawShape } from "zod";
import type { ServerConfig } from "../config.js";
import type { GovernanceAuditLogger } from "../governance.js";
import type { ApprovalOutcome, ApprovalRequest } from "../hitl.js";
import type { LangfuseProjectRegistry } from "../langfuse-client.js";
import type { SelfTracer } from "../telemetry.js";

/**
 * Default lookback for single-trace/session lookups. Langfuse v4 observation
 * reads must be time-bounded; callers can widen it with explicit timestamps.
 */
export const TRACE_LOOKBACK_HOURS = 24 * 30;

export type RegisterToolFn = <T extends ZodRawShape>(
  name: string,
  access: "read" | "write",
  description: string,
  schema: T,
  handler: (args: z.infer<z.ZodObject<T>>) => Promise<CallToolResult>
) => void;

export interface PromptMetadata {
  project: string;
  name: string;
  version: number;
  type: string;
  labels: string[];
  tags: string[];
  config: unknown;
  lintWarnings: string[];
}

export interface ToolContext {
  server: McpServer;
  registry: LangfuseProjectRegistry;
  config: ServerConfig;
  tracer: SelfTracer;
  auditLogger: GovernanceAuditLogger;
  registerTool: RegisterToolFn;
  listPromptsHandler(
    request: ListPromptsRequest,
    overrides?: { label?: string; tag?: string; name?: string; project?: string }
  ): Promise<ListPromptsResult>;
  getPromptHandler(
    request: GetPromptRequest,
    overrides?: { label?: string; version?: number; project?: string }
  ): Promise<{ mcpResult: GetPromptResult; metadata: PromptMetadata }>;
  /** Asks the human to approve a high-risk write (see src/hitl.ts). */
  approve(req: ApprovalRequest): Promise<ApprovalOutcome>;
}
