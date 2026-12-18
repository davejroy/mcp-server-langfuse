/**
 * Single source of truth for tool metadata: toolset, human-readable title,
 * and MCP tool annotations. `registerTool` refuses any tool not listed here,
 * so the catalog, the README table and the tests cannot drift apart.
 *
 * Annotation meanings (MCP spec): readOnlyHint = no side effects;
 * destructiveHint = may overwrite or remove what exists; idempotentHint =
 * repeating the call has no extra effect; openWorldHint = reaches systems
 * beyond Langfuse (the AI Gateway).
 */

import type { Toolset } from "../config.js";

export interface ToolMeta {
  toolset: Toolset;
  title: string;
  access: "read" | "write";
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
}

export const TOOL_CATALOG: Record<string, ToolMeta> = {
  // platform
  "list-projects": { toolset: "platform", title: "List Langfuse projects", access: "read" },
  "check-ai-gateway": { toolset: "platform", title: "Check AI Gateway", access: "read", openWorld: true },
  "audit-langfuse-health": { toolset: "platform", title: "Audit Langfuse health", access: "read" },
  // prompts
  "get-prompts": { toolset: "prompts", title: "List prompts", access: "read" },
  "get-prompt": { toolset: "prompts", title: "Get and compile a prompt", access: "read" },
  "create-prompt": { toolset: "prompts", title: "Create prompt version", access: "write" },
  "promote-prompt-label": {
    toolset: "prompts",
    title: "Move prompt labels",
    access: "write",
    destructive: true,
    idempotent: true,
  },
  "diff-prompt-versions": { toolset: "prompts", title: "Diff prompt versions", access: "read" },
  // skills
  "list-skills": { toolset: "skills", title: "List skills", access: "read" },
  "get-skill": { toolset: "skills", title: "Get skill", access: "read" },
  // observability
  "list-traces": { toolset: "observability", title: "List traces", access: "read" },
  "get-trace": { toolset: "observability", title: "Get trace", access: "read" },
  "list-observations": { toolset: "observability", title: "List observations", access: "read" },
  "list-sessions": { toolset: "observability", title: "List sessions", access: "read" },
  "get-session": { toolset: "observability", title: "Get session", access: "read" },
  "get-daily-metrics": { toolset: "observability", title: "Daily cost and usage", access: "read" },
  // evaluation
  "create-score": { toolset: "evaluation", title: "Create score", access: "write" },
  "list-scores": { toolset: "evaluation", title: "List scores", access: "read" },
  "list-score-configs": { toolset: "evaluation", title: "List score configs", access: "read" },
  "list-annotation-queues": { toolset: "evaluation", title: "List annotation queues", access: "read" },
  "add-to-annotation-queue": {
    toolset: "evaluation",
    title: "Send to annotation queue",
    access: "write",
  },
  "add-comment": { toolset: "evaluation", title: "Comment on a trace or observation", access: "write" },
  // datasets
  "list-datasets": { toolset: "datasets", title: "List datasets", access: "read" },
  "list-dataset-runs": { toolset: "datasets", title: "List dataset runs", access: "read" },
  "promote-trace-to-dataset": { toolset: "datasets", title: "Add trace to dataset", access: "write" },
  "run-dataset-experiment": {
    toolset: "datasets",
    title: "Run dataset experiment",
    access: "write",
    openWorld: true,
  },
  // governance
  "detect-agent-anomalies": { toolset: "governance", title: "Detect agent anomalies", access: "read" },
  "analyze-reasoning-efficiency": {
    toolset: "governance",
    title: "Reasoning token forensics",
    access: "read",
  },
  "forecast-spend-burn-rate": { toolset: "governance", title: "Forecast spend", access: "read" },
  "scan-traces-for-policy-violations": {
    toolset: "governance",
    title: "Scan traces for PII and secrets",
    access: "read",
  },
  "trace-agent-handoffs": { toolset: "governance", title: "Agent handoff timeline", access: "read" },
  "audit-evaluator-drift": { toolset: "governance", title: "Evaluator drift audit", access: "read" },
  "audit-cnsa2-posture": { toolset: "governance", title: "CNSA 2.0 posture audit", access: "read" },
  "verify-audit-chain": { toolset: "governance", title: "Verify audit hash chain", access: "read" },
};
