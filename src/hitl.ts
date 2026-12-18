/**
 * Human-in-the-loop approval for high-risk writes.
 *
 * v2.x issued approval nonces through a tool the agent itself could call, so
 * the "approval" never involved a person. v3 asks the human directly through
 * MCP elicitation (`elicitation/create`): the client shows the request to the
 * user, and the model cannot answer it. The user must also type the target
 * name, so a reflex click is not enough.
 *
 * Decision table for a write that needs approval:
 *
 * | MCP_ALLOW_PRODUCTION_WRITES | client supports elicitation | result                      |
 * | --------------------------- | --------------------------- | --------------------------- |
 * | true                        | any                         | allowed (operator opt-out)  |
 * | false (default)             | yes                         | allowed only if user accepts|
 * | false (default)             | no                          | blocked                     |
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GovernanceAuditLogger } from "./governance.js";

export type ApprovalOutcome =
  | { approved: true; via: "operator-policy" | "elicitation" }
  | { approved: false; reason: string };

export interface ApprovalRequest {
  /** Tool or action name, e.g. "promote-prompt-label". */
  action: string;
  /** Name the user must type to confirm, e.g. the prompt name. */
  confirmName: string;
  /** One-line description of exactly what will change. */
  summary: string;
  project: string;
}

/** Labels that make a prompt write a production change. */
export function touchesProductionLabel(labels: readonly string[] | undefined): boolean {
  return (labels ?? []).some((l) => l.trim().toLowerCase() === "production");
}

/**
 * Asks the human to approve a high-risk write. Never throws: any failure to
 * obtain an explicit, matching acceptance is a denial.
 */
export async function requestHumanApproval(
  server: McpServer,
  opts: {
    allowWithoutApproval: boolean;
    transport: string;
    auditLogger?: GovernanceAuditLogger;
    timeoutMs?: number;
  },
  req: ApprovalRequest
): Promise<ApprovalOutcome> {
  const audit = (outcome: "ok" | "error", decision: string) =>
    opts.auditLogger?.record({
      tool: `hitl:${req.action}`,
      project: req.project,
      transport: opts.transport,
      args: { action: req.action, target: req.confirmName, decision },
      outcome,
      durationMs: 0,
    });

  if (opts.allowWithoutApproval) {
    audit("ok", "operator-policy");
    return { approved: true, via: "operator-policy" };
  }

  const caps = server.server.getClientCapabilities();
  if (!caps?.elicitation) {
    audit("error", "no-elicitation");
    return {
      approved: false,
      reason:
        "This change needs human approval, and this MCP client cannot show an approval prompt (no elicitation support). " +
        "Make the change in the Langfuse UI, use a client with elicitation support, or have the operator set MCP_ALLOW_PRODUCTION_WRITES=true.",
    };
  }

  try {
    const result = await server.server.elicitInput(
      {
        message:
          `Approval needed: ${req.summary}\n\n` +
          `Project: ${req.project}\n` +
          `To approve, tick "approve" and type the name "${req.confirmName}" exactly.`,
        requestedSchema: {
          type: "object",
          properties: {
            approve: {
              type: "boolean",
              title: "Approve this change",
              description: req.summary,
            },
            confirmName: {
              type: "string",
              title: `Type "${req.confirmName}" to confirm`,
            },
          },
          required: ["approve", "confirmName"],
        },
      },
      { timeout: opts.timeoutMs ?? 5 * 60_000 }
    );

    if (result.action !== "accept") {
      audit("error", result.action);
      return { approved: false, reason: `The user chose '${result.action}'. Nothing was changed.` };
    }
    const content = (result.content ?? {}) as { approve?: unknown; confirmName?: unknown };
    if (content.approve !== true) {
      audit("error", "not-approved");
      return { approved: false, reason: "The user did not tick approve. Nothing was changed." };
    }
    if (String(content.confirmName ?? "").trim() !== req.confirmName) {
      audit("error", "name-mismatch");
      return {
        approved: false,
        reason: `The confirmation name did not match "${req.confirmName}". Nothing was changed.`,
      };
    }
    audit("ok", "accepted");
    return { approved: true, via: "elicitation" };
  } catch (err) {
    audit("error", "elicitation-failed");
    return {
      approved: false,
      reason: `Approval prompt failed (${err instanceof Error ? err.message : String(err)}). Nothing was changed.`,
    };
  }
}
