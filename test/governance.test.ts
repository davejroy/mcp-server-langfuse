import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { verifyJwtSignatureWithJwk } from "../src/auth.js";
import {
  analyzeAgentAnomalies,
  analyzeReasoningEfficiency,
  diffPromptVersions,
  GovernanceAuditLogger,
  HitlApprovalManager,
  scanTextForPolicyViolations,
  sha384Hex,
  verifyAuditChain,
  verifyAuditLogFile,
} from "../src/governance.js";

/** Build a legacy (pre-migration) SHA-384 chain exactly as <= 2.2.0 wrote it. */
function legacyChain(n: number, startPrev = "0".repeat(96)) {
  const out: Array<Record<string, unknown>> = [];
  let prevHash = startPrev;
  for (let i = 0; i < n; i++) {
    const e: Record<string, unknown> = {
      timestamp: `2026-12-01T00:00:0${i}.000Z`,
      tool: `legacy-tool-${i}`,
      project: "default",
      transport: "stdio",
      argsHashSha384: sha384Hex(JSON.stringify({ i })),
      outcome: "ok",
      durationMs: 10 + i,
      prevHash,
    };
    e.entryHash = sha384Hex(
      `${e.timestamp}|${e.tool}|${e.project}|${e.transport}|${e.argsHashSha384}|${e.outcome}|${e.durationMs}|${e.prevHash}`
    );
    prevHash = e.entryHash as string;
    out.push(e);
  }
  return out;
}

const ev = (tool: string) => ({
  tool,
  project: "default",
  transport: "http",
  args: { tool },
  outcome: "ok" as const,
  durationMs: 5,
});

function tmpLog(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-"));
  const p = path.join(dir, "audit.jsonl");
  fs.writeFileSync(p, lines.map((l) => `${JSON.stringify(l)}\n`).join(""), "utf8");
  return p;
}

const readLog = (p: string) =>
  fs.readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("v2.2 Agentic Governance & CNSA 2.0 Crypto Controls", () => {
  it("chains new audit log entries with SHA-512 hashes", () => {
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
    assert.equal(e1.alg, "sha512");
    assert.equal(e1.entryHash.length, 128); // 512-bit SHA-512 hex
    assert.equal(e1.argsHash.length, 128);
    assert.equal(e1.prevHash, "0".repeat(128));
    assert.equal(e2.prevHash, e1.entryHash);
    const v = verifyAuditChain([e1, e2]);
    assert.equal(v.valid, true, v.error);
    assert.equal(v.sha512Entries, 2);
    assert.equal(v.legacyEntries, 0);
  });

  it("still verifies a legacy SHA-384 chain (entries without alg)", () => {
    const legacy = legacyChain(3);
    const v = verifyAuditChain(legacy);
    assert.equal(v.valid, true, v.error);
    assert.equal(v.legacyEntries, 3);
    // Legacy loggers restarted at genesis on each process start
    const restarted = [...legacy, ...legacyChain(2)];
    const v2 = verifyAuditChain(restarted);
    assert.equal(v2.valid, true, v2.error);
    assert.equal(v2.legacyGenesisRestarts, 1);
  });

  it("resumes a legacy log with an alg-transition entry and verifies the mixed chain", async () => {
    const legacy = legacyChain(3);
    const logPath = tmpLog(legacy);
    const logger = new GovernanceAuditLogger(logPath);
    logger.record(ev("new-1"));
    logger.record(ev("new-2"));
    await logger.flush();

    const all = readLog(logPath);
    assert.equal(all.length, 6);
    const transition = all[3];
    assert.equal(transition.type, "alg-transition");
    assert.equal(transition.fromAlg, "sha384");
    assert.equal(transition.alg, "sha512");
    assert.equal(transition.prevHash, legacy[2].entryHash); // links via legacy hash
    assert.equal(all[4].prevHash, transition.entryHash);
    assert.equal(all[4].alg, "sha512");

    const v = verifyAuditLogFile(logPath);
    assert.equal(v.valid, true, v.error);
    assert.equal(v.legacyEntries, 3);
    assert.equal(v.transitions, 1);
    assert.equal(v.sha512Entries, 2);
    assert.equal(v.lastHash, logger.getLastHash());

    // A second restart resumes the SHA-512 chain without another transition
    const logger2 = new GovernanceAuditLogger(logPath);
    logger2.record(ev("new-3"));
    await logger2.flush();
    const v2 = verifyAuditLogFile(logPath);
    assert.equal(v2.valid, true, v2.error);
    assert.equal(v2.transitions, 1);
    assert.equal(v2.sha512Entries, 3);
  });

  it("rejects a sha512 -> sha384 downgrade and a missing transition entry", async () => {
    const logPath = tmpLog(legacyChain(2));
    const lg = new GovernanceAuditLogger(logPath);
    lg.record(ev("new-1"));
    await lg.flush();
    const mixed = readLog(logPath);
    const last = mixed[mixed.length - 1];

    // Append a legacy SHA-384 entry correctly linked to the SHA-512 tip
    const downgrade = legacyChain(1, last.entryHash as string);
    const v = verifyAuditChain([...mixed, ...downgrade]);
    assert.equal(v.valid, false);
    assert.match(v.error ?? "", /downgrade/);

    // Stripping "alg" to relabel a SHA-512 entry as legacy is also rejected
    const relabelled = { ...last };
    delete relabelled.alg;
    const v2 = verifyAuditChain([...mixed.slice(0, -1), relabelled]);
    assert.equal(v2.valid, false);

    // SHA-512 entry directly after legacy entries (no transition) is rejected
    const noTransition = [...mixed.slice(0, 2), ...mixed.slice(3)];
    const v3 = verifyAuditChain(noTransition);
    assert.equal(v3.valid, false);
    assert.match(v3.error ?? "", /alg-transition/);
  });

  it("detects tampering in both the legacy and the SHA-512 segment", async () => {
    const logPath = tmpLog(legacyChain(3));
    const logger = new GovernanceAuditLogger(logPath);
    logger.record(ev("new-1"));
    logger.record(ev("new-2"));
    await logger.flush();
    const base = readLog(logPath);
    assert.equal(verifyAuditChain(base).valid, true);

    const legacyTampered = base.map((e) => ({ ...e }));
    legacyTampered[1].tool = "forged-tool";
    const v1 = verifyAuditChain(legacyTampered);
    assert.equal(v1.valid, false);
    assert.equal(v1.errorIndex, 1);
    assert.match(v1.error ?? "", /sha384/);

    const newTampered = base.map((e) => ({ ...e }));
    newTampered[4].outcome = "error";
    const v2 = verifyAuditChain(newTampered);
    assert.equal(v2.valid, false);
    assert.equal(v2.errorIndex, 4);
    assert.match(v2.error ?? "", /sha512/);

    const transitionTampered = base.map((e) => ({ ...e }));
    transitionTampered[3].timestamp = "2020-01-01T00:00:00.000Z";
    assert.equal(verifyAuditChain(transitionTampered).valid, false);

    // Deleting an entry in either segment breaks the link
    assert.equal(verifyAuditChain([...base.slice(0, 1), ...base.slice(2)]).valid, false);
    assert.equal(verifyAuditChain([...base.slice(0, 4), ...base.slice(5)]).valid, false);
  });

  it("issues and enforces single-use HMAC-SHA-512 HITL approval tokens", () => {
    const mgr = new HitlApprovalManager("test-seed");
    const { approvalToken } = mgr.issue("promote-prompt-label", "triage:v2->production", 60);
    // v1.<claims>.<HMAC-SHA-512>: 64-byte MAC = 86 base64url chars
    assert.equal(approvalToken.split(".")[2].length, 86);
    assert.equal(mgr.consume(approvalToken, "promote-prompt-label", "wrong-target"), false);
    const second = mgr.issue("promote-prompt-label", "triage:v2->production", 60);
    assert.equal(mgr.consume(second.approvalToken, "promote-prompt-label", "triage:v2->production"), true);
    // Replay must fail
    assert.equal(mgr.consume(second.approvalToken, "promote-prompt-label", "triage:v2->production"), false);
  });


  it("analyzes each trace on its own, so unrelated requests are not a loop", () => {
    const gen = (traceId: string, second: number, input: number) => ({
      traceId,
      name: "chat",
      type: "GENERATION",
      startTime: `2026-12-24T00:00:0${second}.000Z`,
      usage: { input },
    });
    const separate = analyzeAgentAnomalies([gen("a", 1, 100), gen("b", 2, 900), gen("c", 3, 5000)]);
    assert.deepEqual(separate.repeatedCallLoops, []);
    assert.equal(separate.contextBlowupRatio, null);
    assert.equal(separate.tracesAnalyzed, 3);

    // Interleaved traces: the real loop in "a" is still found, and named.
    const mixed = analyzeAgentAnomalies([
      gen("a", 1, 100), gen("b", 2, 50), gen("a", 3, 200), gen("b", 4, 50), gen("a", 5, 500),
    ]);
    assert.deepEqual(mixed.repeatedCallLoops, [{ traceId: "a", name: "chat", consecutiveCount: 3 }]);
    assert.equal(mixed.contextBlowupRatio, 5);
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
