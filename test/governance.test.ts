import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { verifyJwtSignatureWithJwk } from "../src/auth.js";
import {
  analyzeAgentAnomalies,
  analyzeReasoningEfficiency,
  diffPromptVersions,
  GovernanceAuditLogger,
  HitlApprovalManager,
  scanTextForPolicyViolations,
} from "../src/governance.js";

describe("v2.2 Agentic Governance & CNSA 2.0 Crypto Controls", () => {
  it("chains audit log entries with SHA-384 hashes", () => {
    const logger = new GovernanceAuditLogger();
    const e1 = logger.record({
      tool: "list-traces",
      project: "default",
      transport: "http",
      args: { limit: 10 },
      outcome: "ok",
      durationMs: 42,
    });
    const e2 = logger.record({
      tool: "get-trace",
      project: "default",
      transport: "http",
      args: { traceId: "abc" },
      outcome: "ok",
      durationMs: 18,
    });
    assert.equal(e1.entryHash.length, 96); // 384-bit SHA-384 hex
    assert.equal(e2.prevHash, e1.entryHash);
  });

  it("issues and enforces single-use HMAC-SHA-384 HITL approval tokens", () => {
    const mgr = new HitlApprovalManager("test-seed");
    const { approvalToken } = mgr.issue("promote-prompt-label", "triage:v2->production", 60);
    assert.equal(mgr.consume(approvalToken, "promote-prompt-label", "wrong-target"), false);
    const second = mgr.issue("promote-prompt-label", "triage:v2->production", 60);
    assert.equal(mgr.consume(second.approvalToken, "promote-prompt-label", "triage:v2->production"), true);
    // Replay must fail
    assert.equal(mgr.consume(second.approvalToken, "promote-prompt-label", "triage:v2->production"), false);
  });

  it("detects runaway tool-call loops and context blowup", () => {
    const res = analyzeAgentAnomalies([
      { name: "search_siem", startTime: "2026-12-10T01:00:00Z", usage: { input: 500 } },
      { name: "search_siem", startTime: "2026-12-10T01:00:01Z", usage: { input: 1200 } },
      { name: "search_siem", startTime: "2026-12-10T01:00:02Z", usage: { input: 3000 } },
    ]);
    assert.equal(res.repeatedCallLoops.length, 1);
    assert.equal(res.repeatedCallLoops[0].consecutiveCount, 3);
    assert.equal(res.contextBlowupRatio, 6);
  });

  it("computes reasoning-to-output token efficiency", () => {
    const res = analyzeReasoningEfficiency([
      { type: "GENERATION", usage: { output: 100 }, usageDetails: { reasoning: 800 } },
    ]);
    assert.equal(res.reasoningToOutputRatio, 8);
    assert.match(res.recommendations[0], /high/);
  });

  it("diffs prompt versions and scans for PII/secrets", () => {
    const diff = diffPromptVersions("Line 1\nLine 2", "Line 1\nLine 3", { temp: 0.2 }, { temp: 0.5 });
    assert.deepEqual(diff.addedLines, ["Line 3"]);
    assert.deepEqual(diff.removedLines, ["Line 2"]);
    assert.equal(diff.configChanged, true);

    const hits = scanTextForPolicyViolations("Contact user@example.com SSN 123-45-6789");
    assert.ok(hits.includes("EMAIL"));
    assert.ok(hits.includes("SSN"));
  });

  it("cryptographically verifies ES384 JWT signatures using native node:crypto JWK", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
      namedCurve: "P-384",
    });
    const pubJwk = publicKey.export({ format: "jwk" }) as { kty: string; [k: string]: unknown };
    const header = Buffer.from(JSON.stringify({ alg: "ES384", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ iss: "https://idp.example.com", sub: "agent-1", exp: Math.floor(Date.now() / 1000) + 600 })
    ).toString("base64url");
    const sig = crypto
      .sign("SHA384", Buffer.from(`${header}.${payload}`, "utf8"), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      })
      .toString("base64url");

    const verified = verifyJwtSignatureWithJwk(`${header}.${payload}.${sig}`, pubJwk);
    assert.equal(verified.valid, true);
    assert.equal(verified.payload?.sub, "agent-1");

    const tampered = verifyJwtSignatureWithJwk(`${header}.${payload}X.${sig}`, pubJwk);
    assert.equal(tampered.valid, false);
  });
});
