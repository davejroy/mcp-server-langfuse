/**
 * Agentic governance, anomaly detection, reasoning forensics, HITL approvals,
 * and SHA-384 tamper-evident audit logging (CNSA 2.0 aligned hashing).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isBlockedMetadataHost, redactSecrets } from "./security.js";

/**
 * CNSA 2.0 aligned hash helper (SHA-384, FIPS 180-4).
 */
export function sha384Hex(input: string): string {
  return crypto.createHash("sha384").update(input, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// 1. Human-in-the-Loop (HITL) Approval Nonces (HMAC-SHA-384)
// ---------------------------------------------------------------------------

export interface ApprovalRecord {
  action: string;
  target: string;
  expiresAtMs: number;
}

/**
 * Issues and verifies short-lived HMAC-SHA-384 approval tokens for high-risk
 * MCP write operations (e.g., promoting prompts to 'production').
 */
export class HitlApprovalManager {
  private readonly signingKey: Buffer;
  private readonly pending = new Map<string, ApprovalRecord>();

  constructor(secretSeed?: string) {
    // Derive a 384-bit signing key using SHA-384 (CNSA 2.0 aligned)
    const raw = secretSeed ?? crypto.randomBytes(48).toString("hex");
    this.signingKey = crypto.createHash("sha384").update(raw, "utf8").digest();
  }

  issue(action: string, target: string, ttlSeconds = 300): {
    approvalToken: string;
    expiresAt: string;
  } {
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    const nonce = crypto.randomBytes(24).toString("hex");
    const payload = `${action}|${target}|${expiresAtMs}|${nonce}`;
    const mac = crypto
      .createHmac("sha384", this.signingKey)
      .update(payload, "utf8")
      .digest("base64url");
    const token = `${nonce}.${mac}`;
    this.pending.set(token, { action, target, expiresAtMs });
    return {
      approvalToken: token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  consume(token: string, expectedAction: string, expectedTarget: string): boolean {
    const rec = this.pending.get(token);
    if (!rec) return false;
    this.pending.delete(token); // Single-use nonce
    if (Date.now() > rec.expiresAtMs) return false;
    return rec.action === expectedAction && rec.target === expectedTarget;
  }
}

// ---------------------------------------------------------------------------
// 2. Tamper-Evident SHA-384 Hash-Chained Audit Logger (JSONL + Webhook)
// ---------------------------------------------------------------------------

export interface AuditEntry {
  timestamp: string;
  tool: string;
  project: string;
  transport: string;
  argsHashSha384: string;
  outcome: "ok" | "error";
  durationMs: number;
  prevHash: string;
  entryHash: string;
}

export class GovernanceAuditLogger {
  private lastHash = "0".repeat(96); // 384-bit genesis hash

  constructor(
    private readonly logPath?: string,
    private readonly webhookUrl?: string
  ) {
    if (webhookUrl && isBlockedMetadataHost(webhookUrl)) {
      throw new Error(
        "MCP_AUDIT_WEBHOOK_URL cannot target cloud metadata or link-local addresses."
      );
    }
  }

  record(event: {
    tool: string;
    project: string;
    transport: string;
    args: unknown;
    outcome: "ok" | "error";
    durationMs: number;
  }): AuditEntry {
    const timestamp = new Date().toISOString();
    const argsHashSha384 = sha384Hex(
      redactSecrets(JSON.stringify(event.args ?? {}))
    );
    const prevHash = this.lastHash;
    const canonical = `${timestamp}|${event.tool}|${event.project}|${event.transport}|${argsHashSha384}|${event.outcome}|${event.durationMs}|${prevHash}`;
    const entryHash = sha384Hex(canonical);
    this.lastHash = entryHash;

    const entry: AuditEntry = {
      timestamp,
      tool: event.tool,
      project: event.project,
      transport: event.transport,
      argsHashSha384,
      outcome: event.outcome,
      durationMs: event.durationMs,
      prevHash,
      entryHash,
    };

    if (this.logPath) {
      try {
        fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
        fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, "utf8");
      } catch {
        // Do not break MCP tool execution on audit disk write failure
      }
    }

    if (this.webhookUrl) {
      void fetch(this.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry),
      }).catch(() => {});
    }

    return entry;
  }

  getLastHash(): string {
    return this.lastHash;
  }
}

// ---------------------------------------------------------------------------
// 3. Agent Loop & Context Blowup Anomaly Detector
// ---------------------------------------------------------------------------

export interface ObservationLike {
  id?: string;
  name?: string | null;
  type?: string | null;
  level?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  usage?: {
    input?: number | null;
    output?: number | null;
    total?: number | null;
  } | null;
  usageDetails?: Record<string, number> | null;
  metadata?: unknown;
}

export function analyzeAgentAnomalies(observations: ObservationLike[]): {
  totalObservations: number;
  errorCount: number;
  repeatedCallLoops: Array<{ name: string; consecutiveCount: number }>;
  contextBlowupRatio: number | null;
  findings: string[];
} {
  const sorted = [...observations].sort((a, b) =>
    String(a.startTime ?? "").localeCompare(String(b.startTime ?? ""))
  );

  let errorCount = 0;
  const repeatedCallLoops: Array<{ name: string; consecutiveCount: number }> = [];
  let prevName = "";
  let streak = 0;
  const inputTokensSeries: number[] = [];

  for (const obs of sorted) {
    if (obs.level === "ERROR") errorCount++;
    const name = obs.name ?? obs.type ?? "unnamed";
    if (name === prevName) {
      streak++;
    } else {
      if (streak >= 3) {
        repeatedCallLoops.push({ name: prevName, consecutiveCount: streak });
      }
      prevName = name;
      streak = 1;
    }
    const inTokens =
      obs.usage?.input ??
      (obs.usageDetails ? obs.usageDetails.input : undefined);
    if (typeof inTokens === "number" && inTokens > 0) {
      inputTokensSeries.push(inTokens);
    }
  }
  if (streak >= 3) {
    repeatedCallLoops.push({ name: prevName, consecutiveCount: streak });
  }

  const contextBlowupRatio =
    inputTokensSeries.length >= 2
      ? Number(
          (
            inputTokensSeries[inputTokensSeries.length - 1] /
            Math.max(1, inputTokensSeries[0])
          ).toFixed(2)
        )
      : null;

  const findings: string[] = [];
  if (repeatedCallLoops.length > 0) {
    findings.push(
      `Detected ${repeatedCallLoops.length} repetitive call loop(s): ${repeatedCallLoops
        .map((l) => `${l.name} (${l.consecutiveCount}x)`)
        .join(", ")}.`
    );
  }
  if (contextBlowupRatio !== null && contextBlowupRatio >= 4) {
    findings.push(
      `Input token context grew ${contextBlowupRatio}x from first to last generation; consider summarizing tool outputs between steps.`
    );
  }
  if (observations.length > 0 && errorCount / observations.length >= 0.25) {
    findings.push(
      `High observation error ratio (${errorCount}/${observations.length}); check tool schemas and retry policies.`
    );
  }
  if (findings.length === 0) {
    findings.push("No runaway loops, error spikes, or context blowups detected.");
  }

  return {
    totalObservations: observations.length,
    errorCount,
    repeatedCallLoops,
    contextBlowupRatio,
    findings,
  };
}

// ---------------------------------------------------------------------------
// 4. Reasoning / Thinking-Token Forensics
// ---------------------------------------------------------------------------

export function analyzeReasoningEfficiency(observations: ObservationLike[]): {
  generationsAnalyzed: number;
  totalReasoningTokens: number;
  totalOutputTokens: number;
  reasoningToOutputRatio: number | null;
  recommendations: string[];
} {
  let generationsAnalyzed = 0;
  let totalReasoningTokens = 0;
  let totalOutputTokens = 0;

  for (const obs of observations) {
    if (obs.type !== "GENERATION") continue;
    generationsAnalyzed++;
    const details = obs.usageDetails ?? {};
    const reasoning =
      details.reasoning ??
      details.reasoning_tokens ??
      details.thinking ??
      details.output_reasoning ??
      0;
    const output = obs.usage?.output ?? details.output ?? 0;
    totalReasoningTokens += Number(reasoning) || 0;
    totalOutputTokens += Number(output) || 0;
  }

  const reasoningToOutputRatio =
    totalOutputTokens > 0
      ? Number((totalReasoningTokens / totalOutputTokens).toFixed(2))
      : null;

  const recommendations: string[] = [];
  if (generationsAnalyzed === 0) {
    recommendations.push("No GENERATION observations found in the sampled window.");
  } else if (totalReasoningTokens === 0) {
    recommendations.push(
      "No reasoning/thinking tokens recorded in usageDetails. Ensure your SDK or AI Gateway captures reasoning tokens per Langfuse best practices."
    );
  } else if (reasoningToOutputRatio !== null && reasoningToOutputRatio > 5) {
    recommendations.push(
      `Reasoning-to-output token ratio is high (${reasoningToOutputRatio}x). Consider capping reasoning effort on routine tool-routing steps.`
    );
  } else {
    recommendations.push(
      `Reasoning token usage looks balanced (${totalReasoningTokens} reasoning vs ${totalOutputTokens} output tokens).`
    );
  }

  return {
    generationsAnalyzed,
    totalReasoningTokens,
    totalOutputTokens,
    reasoningToOutputRatio,
    recommendations,
  };
}

// ---------------------------------------------------------------------------
// 5. Prompt & Skill Semantic Diffing
// ---------------------------------------------------------------------------

export function diffPromptVersions(
  fromText: string,
  toText: string,
  fromConfig: unknown,
  toConfig: unknown
): {
  addedLines: string[];
  removedLines: string[];
  configChanged: boolean;
} {
  const fromLines = fromText.split("\n");
  const toLines = toText.split("\n");
  const fromSet = new Set(fromLines);
  const toSet = new Set(toLines);

  return {
    addedLines: toLines.filter((line) => !fromSet.has(line)),
    removedLines: fromLines.filter((line) => !toSet.has(line)),
    configChanged: JSON.stringify(fromConfig ?? {}) !== JSON.stringify(toConfig ?? {}),
  };
}

// ---------------------------------------------------------------------------
// 6. PII & Policy Guardrail Scanner
// ---------------------------------------------------------------------------

const POLICY_RULES: Array<{ category: string; pattern: RegExp }> = [
  { category: "SSN", pattern: /\b\d{3}-\d{2}-\d{4}\b/ },
  { category: "CREDIT_CARD", pattern: /\b(?:\d[ -]*?){13,16}\b/ },
  { category: "PRIVATE_KEY", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { category: "API_SECRET", pattern: /\b(?:sk-lf-|sk-proj-|sk-ant-|ghp_|AKIA)[A-Za-z0-9_-]{12,}\b/ },
  { category: "EMAIL", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
];

export function scanTextForPolicyViolations(text: string): string[] {
  const hits: string[] = [];
  for (const rule of POLICY_RULES) {
    if (rule.pattern.test(text)) {
      hits.push(rule.category);
    }
  }
  return hits;
}
