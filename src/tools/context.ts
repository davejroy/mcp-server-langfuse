/** Shared context handed to every toolset module. */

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
import type { ApprovalSpec } from "../hitl.js";
import type { LangfuseProjectRegistry } from "../langfuse-client.js";

/**
 * Default lookback for single-trace/session lookups. Langfuse v4 observation
 * reads must be time-bounded; callers can widen it with explicit timestamps.
 */
export const TRACE_LOOKBACK_HOURS = 24 * 30;

export interface ToolOptions<A> {
  /** How a person approves this call. Required for write tools. */
  approval?: ApprovalSpec<A>;
  /** Multiplies MCP_TOOL_TIMEOUT_MS for intrinsically long tools. */
  timeoutMultiplier?: number;
}

export type RegisterToolFn = <T extends ZodRawShape>(
  name: string,
  access: "read" | "write",
  description: string,
  schema: T,
  handler: (args: z.infer<z.ZodObject<T>>) => Promise<CallToolResult>,
  opts?: ToolOptions<z.infer<z.ZodObject<T>>>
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
  registry: LangfuseProjectRegistry;
  config: ServerConfig;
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
}
