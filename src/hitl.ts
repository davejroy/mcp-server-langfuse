/**
 * Human approval for writes.
 *
 * A write needs approval when MCP_REQUIRE_WRITE_APPROVAL is on, or when it
 * assigns a protected label (e.g. 'production') and MCP_ALLOW_PRODUCTION_WRITES
 * is off. There are two ways to approve, and the model can use neither alone:
 *
 * 1. Out-of-band token: a person runs `node build/src/approve.js` with
 *    MCP_APPROVAL_SECRET. Single use, bound to the tool and target. Works with
 *    headless clients and stateless HTTP.
 * 2. In-chat prompt (MCP elicitation): the client asks the user, who must also
 *    type the target name. This trusts the client to show the prompt to a
 *    person; MCP_APPROVAL_MODE=token turns it off.
 *
 * Anything short of an explicit approval is a denial.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerConfig } from "./config.js";
import type { HitlApprovalManager } from "./governance.js";
import { describeErrorSync } from "./utils.js";

export const APPROVAL_PROMPT_TIMEOUT_MS = 5 * 60_000;

/** How a write tool describes itself to the person approving it. */
export interface ApprovalSpec<A> {
  /** Exact string an out-of-band token is bound to. */
  target: (args: A) => string;
  /** Format of `target`, for the tool description. */
  targetDoc: string;
  /** Name the person must type to approve in chat. */
  confirm: (args: A) => string;
  /** What will change. Wrap argument values in {@link show}. */
  summary: (args: A) => string;
  /** Prompt labels this call assigns, checked against the protected labels. */
  labels?: (args: A) => readonly string[] | undefined;
}

export type ApprovalDecision =
  | { approved: true; via: "token" | "elicitation" }
  | { approved: false; decision: string; reason: string };

/**
 * Renders a model-supplied value for an approval prompt: quoted, on one line,
 * length-capped, with control and invisible characters (newlines, bidi
 * overrides) replaced so it cannot fake other parts of the prompt.
 */
export function show(value: unknown, max = 200): string {
  const text = String(value ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ");
  return `"${text.length > max ? `${text.slice(0, max)}... (${text.length} chars)` : text}"`;
}

/** The labels in `labels` that are protected, normalized. */
export function protectedLabelsIn(
  labels: readonly string[] | undefined,
  config: Pick<ServerConfig, "protectedLabels">
): string[] {
  return (labels ?? [])
    .map((l) => l.trim().toLowerCase())
    .filter((l) => config.protectedLabels.includes(l));
}

/** True when this call must be approved by a person. */
export function needsApproval<A>(
  spec: ApprovalSpec<A>,
  args: A,
  config: Pick<ServerConfig, "requireWriteApproval" | "allowProductionWrites" | "protectedLabels">
): boolean {
  if (config.requireWriteApproval) return true;
  return !config.allowProductionWrites && protectedLabelsIn(spec.labels?.(args), config).length > 0;
}

function supportsPrompt(server: McpServer): boolean {
  const cap = server.server.getClientCapabilities()?.elicitation as
    | { form?: unknown; url?: unknown }
    | undefined;
  // An empty capability means form mode; `url` alone means no form support.
  return cap !== undefined && (cap.form !== undefined || cap.url === undefined);
}

/** Servers with an approval prompt on screen (one at a time per session). */
const pending = new WeakSet<McpServer>();

/** Decides an approval. Never throws. */
export async function requestApproval<A>(
  server: McpServer,
  config: Pick<ServerConfig, "approvalMode" | "approvalSecret">,
  approvals: HitlApprovalManager,
  req: {
    tool: string;
    project: string;
    spec: ApprovalSpec<A>;
    args: A;
    token?: unknown;
    signal?: AbortSignal;
    requestId?: string | number;
    timeoutMs?: number;
  }
): Promise<ApprovalDecision> {
  const deny = (decision: string, reason: string): ApprovalDecision => ({
    approved: false,
    decision,
    reason: `${reason} Nothing was changed.`,
  });
  const target = req.spec.target(req.args);
  const cli = config.approvalSecret
    ? `A person can mint a single-use token with: node build/src/approve.js --action '${req.tool}' --target '${target.replace(/'/g, `'\\''`)}' and you can retry with approvalToken.`
    : "Out-of-band tokens (build/src/approve.js) are off until the operator sets MCP_APPROVAL_SECRET.";

  if (req.token !== undefined) {
    return config.approvalSecret &&
      typeof req.token === "string" &&
      approvals.consume(req.token, req.tool, target)
      ? { approved: true, via: "token" }
      : deny("bad-token", `The approvalToken is invalid, expired, already used, or for another target. ${cli}`);
  }

  if (config.approvalMode === "token") {
    return deny("token-required", `This write needs an out-of-band approval token. ${cli}`);
  }
  if (!supportsPrompt(server)) {
    return deny(
      "no-elicitation",
      `This write needs human approval, and this MCP session cannot show an approval prompt (no elicitation support). ${cli}`
    );
  }
  if (pending.has(server)) {
    return deny("busy", "Another approval prompt is already waiting for the user; retry after it is answered.");
  }

  const confirmName = req.spec.confirm(req.args);
  pending.add(server);
  try {
    const result = await server.server.elicitInput(
      {
        message:
          `Approval needed for ${req.tool}\n\n${req.spec.summary(req.args)}\n` +
          `Project: ${show(req.project)}\n\n` +
          `To approve, tick the box and type the name ${show(confirmName)} without quotes.`,
        requestedSchema: {
          type: "object",
          properties: {
            approve: { type: "boolean", title: "Approve this change", default: false },
            confirmName: { type: "string", title: "Type the name to confirm" },
          },
          required: ["approve", "confirmName"],
        },
      },
      {
        timeout: req.timeoutMs ?? APPROVAL_PROMPT_TIMEOUT_MS,
        signal: req.signal,
        relatedRequestId: req.requestId,
      }
    );
    if (result.action !== "accept") {
      return deny(result.action, `The user chose '${result.action}'.`);
    }
    if (result.content?.approve !== true) {
      return deny("not-ticked", "The user did not tick approve.");
    }
    if (String(result.content.confirmName ?? "").trim() !== confirmName.trim()) {
      return deny("name-mismatch", "The typed name did not match.");
    }
    return { approved: true, via: "elicitation" };
  } catch (error) {
    return deny("prompt-failed", `The approval prompt failed (${describeErrorSync(error)}).`);
  } finally {
    pending.delete(server);
  }
}
