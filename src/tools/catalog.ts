/**
 * Single source of truth for tool metadata: toolset, title and MCP
 * annotations. `registerTool` refuses a tool that is not listed here, so the
 * catalog, the docs and the tests cannot drift apart.
 *
 * Defaults: writes are destructive (they overwrite or relabel state) unless
 * marked otherwise. Every tool is open-world (it returns or reaches content
 * from Langfuse or the AI Gateway) unless `openWorld: false`; open-world reads
 * are marked as untrusted data.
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
  "list-projects": { toolset: "platform", title: "List Langfuse projects", access: "read", openWorld: false },
  "check-ai-gateway": { toolset: "platform", title: "Check AI Gateway", access: "read" },
  "audit-langfuse-health": { toolset: "platform", title: "Audit Langfuse health", access: "read" },
  // prompts
  "get-prompts": { toolset: "prompts", title: "List prompts", access: "read" },
  "get-prompt": { toolset: "prompts", title: "Get and compile a prompt", access: "read" },
  "create-prompt": { toolset: "prompts", title: "Create prompt version", access: "write" },
  "promote-prompt-label": {
    toolset: "prompts",
    title: "Move prompt labels",
    access: "write",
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
    destructive: false,
  },
  "add-comment": { toolset: "evaluation", title: "Add comment", access: "write", destructive: false },
  // datasets
  "list-datasets": { toolset: "datasets", title: "List datasets", access: "read" },
  "list-dataset-runs": { toolset: "datasets", title: "List dataset runs", access: "read" },
  "promote-trace-to-dataset": { toolset: "datasets", title: "Add trace to dataset", access: "write", destructive: false },
  "run-dataset-experiment": {
    toolset: "datasets",
    title: "Run dataset experiment",
    access: "write",
    destructive: false,
  },
  // governance
  "detect-agent-anomalies": { toolset: "governance", title: "Detect agent anomalies", access: "read" },
  "analyze-reasoning-efficiency": {
    toolset: "governance",
    title: "Reasoning token forensics",
    access: "read",
  },
  "forecast-spend-burn-rate": { toolset: "governance", title: "Forecast spend", access: "read" },
  "get-usage-breakdown": { toolset: "governance", title: "Usage and cost breakdown", access: "read" },
  "audit-model-prices": { toolset: "governance", title: "Audit model prices", access: "read" },
  "scan-traces-for-policy-violations": {
    toolset: "governance",
    title: "Scan traces for PII and secrets",
    access: "read",
  },
  "trace-agent-handoffs": { toolset: "governance", title: "Agent handoff timeline", access: "read" },
  "audit-evaluator-drift": { toolset: "governance", title: "Evaluator drift audit", access: "read" },
  "audit-cnsa2-posture": { toolset: "governance", title: "CNSA 2.0 posture audit", access: "read", openWorld: false },
  "verify-audit-chain": { toolset: "governance", title: "Verify audit hash chain", access: "read", openWorld: false },
};
