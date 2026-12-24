/**
 * Agentic governance, anomaly detection, reasoning forensics, HITL approvals,
 * and SHA-512 tamper-evident audit logging (CNSA 2.0 aligned hashing).
 *
 * House standard: SHA-512 wherever possible. SHA-384 is retained ONLY to
 * verify legacy audit-chain entries written before the SHA-512 migration.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { boundedFetch } from "./guardrails.js";
import { isBlockedMetadataHost, redactSecrets } from "./security.js";

/**
 * SHA-512 hex digest (FIPS 180-4). House-standard hash for new audit entries.
 */
export function sha512Hex(input: string): string {
  return crypto.createHash("sha512").update(input, "utf8").digest("hex");
}

/**
 * SHA-384 hex digest. Exception to the SHA-512 house standard: kept only so
 * legacy (pre-migration) audit-chain entries can still be verified. Do not
 * use for new data.
 */
export function sha384Hex(input: string): string {
  return crypto.createHash("sha384").update(input, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// 1. Human-in-the-Loop (HITL) Approval Nonces (HMAC-SHA-512)
// ---------------------------------------------------------------------------

export interface ApprovalRecord {
  action: string;
  target: string;
  expiresAtMs: number;
}

/**
 * Issues and verifies short-lived HMAC-SHA-512 approval tokens for high-risk
 * MCP write operations (e.g., promoting prompts to 'production').
 *
 * Tokens are self-contained and stateless so they can be minted
 * OUT-OF-BAND by a human (`node build/src/approve.js`, sharing only
 * MCP_APPROVAL_SECRET) and verified by the server:
 *
 *   v1.<base64url(JSON{a: action, t: target, e: expiresAtMs, n: nonce})>.<base64url(HMAC-SHA-512)>
 *
 * Verification is constant-time; each nonce is single-use (a bounded,
 * expiry-pruned replay set). No MCP tool can mint tokens, so the model
 * cannot approve its own writes.
 */
export class HitlApprovalManager {
  private readonly signingKey: Buffer;
  /** nonce -> expiresAtMs of consumed tokens (replay protection). */
  private readonly consumed = new Map<string, number>();
  /** Hard cap on the replay set; oldest entries are evicted first. */
  static readonly MAX_CONSUMED = 10_000;
  static readonly MAX_TTL_SECONDS = 3600;
  static readonly MAX_FIELD_CHARS = 1024;

  constructor(secretSeed?: string) {
    // Derive a 512-bit signing key using SHA-512 (house standard). Without a
    // configured secret, a random per-process key means no token verifies.
    const raw = secretSeed ?? crypto.randomBytes(64).toString("hex");
    this.signingKey = crypto.createHash("sha512").update(`hitl-approval-v1|${raw}`, "utf8").digest();
  }

  private mac(body: string): string {
    return crypto.createHmac("sha512", this.signingKey).update(body, "utf8").digest("base64url");
  }

  issue(action: string, target: string, ttlSeconds = 300): {
    approvalToken: string;
    expiresAt: string;
  } {
    if (action.length > HitlApprovalManager.MAX_FIELD_CHARS || target.length > HitlApprovalManager.MAX_FIELD_CHARS) {
      throw new Error("action/target too long");
    }
    const ttl = Math.min(Math.max(1, ttlSeconds), HitlApprovalManager.MAX_TTL_SECONDS);
    const expiresAtMs = Date.now() + ttl * 1000;
    const nonce = crypto.randomBytes(32).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({ a: action, t: target, e: expiresAtMs, n: nonce }),
      "utf8"
    ).toString("base64url");
    return {
      approvalToken: `v1.${body}.${this.mac(body)}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Number of nonces in the replay set. */
  get consumedCount(): number {
    return this.consumed.size;
  }

  /** Removes expired nonces from the replay set. */
  prune(nowMs = Date.now()): void {
    for (const [nonce, exp] of this.consumed) {
      if (nowMs > exp) this.consumed.delete(nonce);
    }
  }

  /**
   * Verifies MAC, expiry, action and target, then burns the nonce. Returns
   * false on any mismatch (never throws on attacker input).
   */
  consume(token: string, expectedAction: string, expectedTarget: string): boolean {
    if (typeof token !== "string" || token.length > 4096) return false;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    const [, body, mac] = parts;
    const expected = Buffer.from(this.mac(body), "utf8");
    const given = Buffer.from(mac, "utf8");
    if (expected.length !== given.length) {
      crypto.timingSafeEqual(expected, expected);
      return false;
    }
    if (!crypto.timingSafeEqual(expected, given)) return false;
    let claims: { a?: unknown; t?: unknown; e?: unknown; n?: unknown };
    try {
      claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    const now = Date.now();
    if (typeof claims.e !== "number" || now > claims.e) return false;
    if (typeof claims.n !== "string" || this.consumed.has(claims.n)) return false;
    if (claims.a !== expectedAction || claims.t !== expectedTarget) return false;
    this.prune(now);
    if (this.consumed.size >= HitlApprovalManager.MAX_CONSUMED) {
      const oldest = this.consumed.keys().next().value;
      if (oldest !== undefined) this.consumed.delete(oldest);
    }
    this.consumed.set(claims.n, claims.e);
    return true;
  }
}

// ---------------------------------------------------------------------------
// 2. Tamper-Evident SHA-512 Hash-Chained Audit Logger (JSONL + Webhook)
// ---------------------------------------------------------------------------
//
// Chain format history:
//   - Legacy (<= 2.2.0): entries have no "alg" field, hash with SHA-384, and
//     carry "argsHashSha384". Genesis prevHash is 96 zeros.
//   - Current: entries carry "alg": "sha512" and "argsHash", hash with SHA-512,
//     and bind the algorithm into the hashed canonical string so an entry
//     cannot be relabelled. Genesis prevHash is 128 zeros.
//
// Migration is one-way. When a SHA-512 logger resumes a log whose tail is a
// legacy entry, it first writes an "alg-transition" entry whose prevHash is
// the legacy SHA-384 tip; later SHA-512 entries chain from the transition.

export const AUDIT_HASH_ALG = "sha512" as const;
export const LEGACY_AUDIT_HASH_ALG = "sha384" as const;
export type AuditHashAlg = typeof AUDIT_HASH_ALG | typeof LEGACY_AUDIT_HASH_ALG;

const GENESIS: Record<AuditHashAlg, string> = {
  sha384: "0".repeat(96),
  sha512: "0".repeat(128),
};

/** Legacy (pre-migration) SHA-384 audit entry. */
export interface LegacyAuditEntry {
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

/** Current SHA-512 audit entry for a tool call. */
export interface AuditEntry {
  alg: typeof AUDIT_HASH_ALG;
  timestamp: string;
  tool: string;
  project: string;
  transport: string;
  argsHash: string;
  outcome: "ok" | "error";
  durationMs: number;
  /** Hashed principal (HTTP client key / JWT sub) or transport name. v3+. */
  actor?: string;
  prevHash: string;
  entryHash: string;
  /** HMAC-SHA-512(MCP_AUDIT_HMAC_KEY, entryHash) when a key is configured. */
  mac?: string;
}

/** Marker entry recording the one-way SHA-384 -> SHA-512 transition. */
export interface AuditTransitionEntry {
  type: "alg-transition";
  alg: typeof AUDIT_HASH_ALG;
  fromAlg: typeof LEGACY_AUDIT_HASH_ALG;
  timestamp: string;
  prevHash: string;
  entryHash: string;
}

export type AnyAuditEntry = AuditEntry | AuditTransitionEntry | LegacyAuditEntry;

function legacyCanonical(e: LegacyAuditEntry): string {
  return `${e.timestamp}|${e.tool}|${e.project}|${e.transport}|${e.argsHashSha384}|${e.outcome}|${e.durationMs}|${e.prevHash}`;
}

function entryCanonical(e: Omit<AuditEntry, "entryHash" | "mac">): string {
  const v2 = `${e.alg}|${e.timestamp}|${e.tool}|${e.project}|${e.transport}|${e.argsHash}|${e.outcome}|${e.durationMs}|${e.prevHash}`;
  // v3 binds the actor into the hash; entries without an actor keep the v2
  // canonical form so existing chains verify unchanged.
  return e.actor === undefined ? `v2|${v2}` : `v3|${v2}|${e.actor}`;
}

/** HMAC-SHA-512 over an entry hash (keyed chain, MCP_AUDIT_HMAC_KEY). */
export function auditMac(key: string, entryHash: string): string {
  return crypto.createHmac("sha512", key).update(entryHash, "utf8").digest("hex");
}

function transitionCanonical(e: Omit<AuditTransitionEntry, "entryHash">): string {
  return `v2|${e.alg}|${e.timestamp}|${e.type}|${e.fromAlg}->${e.alg}|${e.prevHash}`;
}

/** Algorithm of a stored entry; entries without "alg" are legacy SHA-384. */
export function auditEntryAlg(entry: { alg?: unknown }): AuditHashAlg | null {
  if (entry.alg === undefined) return LEGACY_AUDIT_HASH_ALG;
  if (entry.alg === AUDIT_HASH_ALG) return AUDIT_HASH_ALG;
  return null;
}

export interface AuditChainVerification {
  valid: boolean;
  entries: number;
  legacyEntries: number;
  sha512Entries: number;
  transitions: number;
  /** Legacy loggers restarted from genesis on every process start. */
  legacyGenesisRestarts: number;
  lastHash: string | null;
  /** 0-based index of the first failing entry, when invalid. */
  errorIndex?: number;
  error?: string;
}

/**
 * Verify a hash-chained audit log. Accepts a legacy SHA-384 segment followed
 * by a SHA-512 segment (joined by an explicit "alg-transition" entry), and
 * rejects any downgrade from SHA-512 back to SHA-384.
 */
export function verifyAuditChain(
  entries: unknown[],
  opts: { hmacKey?: string } = {}
): AuditChainVerification {
  const res: AuditChainVerification = {
    valid: true,
    entries: entries.length,
    legacyEntries: 0,
    sha512Entries: 0,
    transitions: 0,
    legacyGenesisRestarts: 0,
    lastHash: null,
  };
  const fail = (i: number, msg: string): AuditChainVerification => ({
    ...res,
    valid: false,
    errorIndex: i,
    error: msg,
  });

  let prevHash: string | null = null;
  let prevAlg: AuditHashAlg | null = null;

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!raw || typeof raw !== "object") return fail(i, "entry is not an object");
    const e = raw as Record<string, unknown>;
    const alg = auditEntryAlg(e);
    if (!alg) return fail(i, `unsupported hash algorithm '${String(e.alg)}'`);
    if (typeof e.prevHash !== "string" || typeof e.entryHash !== "string") {
      return fail(i, "missing prevHash/entryHash");
    }

    if (alg === LEGACY_AUDIT_HASH_ALG) {
      if (prevAlg === AUDIT_HASH_ALG) {
        return fail(i, "algorithm downgrade: sha384 entry after sha512 entries");
      }
      if (e.prevHash !== prevHash) {
        // Pre-migration loggers did not resume from the log tail, so each
        // process start began a fresh legacy chain at the SHA-384 genesis.
        if (e.prevHash !== GENESIS.sha384) return fail(i, "broken chain link (prevHash mismatch)");
        if (prevHash !== null) res.legacyGenesisRestarts++;
      }
      if (sha384Hex(legacyCanonical(e as unknown as LegacyAuditEntry)) !== e.entryHash) {
        return fail(i, "entryHash mismatch (sha384 entry tampered)");
      }
      res.legacyEntries++;
    } else if (e.type === "alg-transition") {
      if (e.fromAlg !== LEGACY_AUDIT_HASH_ALG) return fail(i, "transition has unsupported fromAlg");
      if (prevAlg !== LEGACY_AUDIT_HASH_ALG || prevHash === null) {
        return fail(i, "alg-transition entry must directly follow a legacy sha384 entry");
      }
      if (e.prevHash !== prevHash) return fail(i, "broken chain link (prevHash mismatch)");
      if (sha512Hex(transitionCanonical(e as unknown as AuditTransitionEntry)) !== e.entryHash) {
        return fail(i, "entryHash mismatch (transition entry tampered)");
      }
      res.transitions++;
    } else {
      if (prevAlg === LEGACY_AUDIT_HASH_ALG) {
        return fail(i, "sha512 entry follows legacy sha384 entry without an alg-transition entry");
      }
      if (prevHash === null) {
        if (e.prevHash !== GENESIS.sha512) return fail(i, "first entry does not start at genesis");
      } else if (e.prevHash !== prevHash) {
        return fail(i, "broken chain link (prevHash mismatch)");
      }
      if (sha512Hex(entryCanonical(e as unknown as AuditEntry)) !== e.entryHash) {
        return fail(i, "entryHash mismatch (sha512 entry tampered)");
      }
      if (opts.hmacKey) {
        const want = Buffer.from(auditMac(opts.hmacKey, e.entryHash), "utf8");
        const got = Buffer.from(typeof e.mac === "string" ? e.mac : "", "utf8");
        if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
          return fail(i, "audit MAC mismatch (entry forged or key wrong)");
        }
      }
      res.sha512Entries++;
    }

    prevHash = e.entryHash;
    prevAlg = alg;
    res.lastHash = prevHash;
  }
  return res;
}

/** Parse and verify a JSONL audit log file. */
export function verifyAuditLogFile(
  logPath: string,
  opts: { hmacKey?: string } = {}
): AuditChainVerification {
  const lines = fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  const entries: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      entries.push(JSON.parse(lines[i]));
    } catch {
      return {
        valid: false,
        entries: lines.length,
        legacyEntries: 0,
        sha512Entries: 0,
        transitions: 0,
        legacyGenesisRestarts: 0,
        lastHash: null,
        errorIndex: i,
        error: "invalid JSON line",
      };
    }
  }
  return verifyAuditChain(entries, opts);
}

/** Read the last non-empty line of a file without loading it whole. */
function readLastLine(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size === 0) return null;
    const chunk = 64 * 1024;
    let pos = size;
    let tail = "";
    while (pos > 0) {
      const len = Math.min(chunk, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      tail = buf.toString("utf8") + tail;
      const trimmed = tail.trimEnd();
      const nl = trimmed.lastIndexOf("\n");
      if (nl >= 0) return trimmed.slice(nl + 1);
      if (pos === 0) return trimmed || null;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export class GovernanceAuditLogger {
  private lastHash = GENESIS.sha512; // 512-bit genesis hash
  /** Set when resuming a legacy SHA-384 log: a transition entry is due. */
  private pendingTransitionFrom: string | null = null;

  get keyed(): boolean {
    return !!this.hmacKey;
  }

  get sinkConfigured(): boolean {
    return !!(this.logPath || this.webhookUrl);
  }

  /** Count of failed audit file writes (surfaced by audit-cnsa2-posture). */
  public writeFailures = 0;
  /** Count of failed audit webhook deliveries. */
  public webhookFailures = 0;

  constructor(
    private readonly logPath?: string,
    private readonly webhookUrl?: string,
    private readonly hmacKey?: string
  ) {
    if (webhookUrl && isBlockedMetadataHost(webhookUrl)) {
      throw new Error(
        "MCP_AUDIT_WEBHOOK_URL cannot target cloud metadata or link-local addresses."
      );
    }
    if (logPath) this.resumeFromLog(logPath);
  }

  /** Continue the chain from an existing log's tail (legacy or current). */
  private resumeFromLog(logPath: string): void {
    const last = readLastLine(logPath);
    if (!last) return;
    try {
      const tail = JSON.parse(last) as Record<string, unknown>;
      if (typeof tail.entryHash !== "string") return;
      const alg = auditEntryAlg(tail);
      if (alg === AUDIT_HASH_ALG) {
        this.lastHash = tail.entryHash;
      } else if (alg === LEGACY_AUDIT_HASH_ALG) {
        this.pendingTransitionFrom = tail.entryHash;
      }
    } catch {
      // Unparseable tail: start a fresh SHA-512 chain; verification will flag it.
    }
  }

  /** Lines waiting for the async writer, and the writer's promise. */
  private queue: string[] = [];
  private writing: Promise<void> | null = null;
  private dirReady = false;
  /** Hard cap on queued lines; beyond it lines are dropped and counted. */
  static readonly MAX_QUEUED_LINES = 10_000;

  private noteWriteFailure(err: unknown): void {
    this.writeFailures += 1;
    if (this.writeFailures === 1 || this.writeFailures % 100 === 0) {
      console.error(
        `[audit] write to MCP_AUDIT_LOG_PATH failed (${this.writeFailures} total): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Append-only async writer: one fs.appendFile per drained batch, never
   * blocking the event loop on the tool-call path. Order is preserved.
   */
  private drain(): Promise<void> {
    if (this.writing) return this.writing;
    const logPath = this.logPath!;
    this.writing = (async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.join("");
        const lines = this.queue.length;
        this.queue = [];
        try {
          if (!this.dirReady) {
            await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
            this.dirReady = true;
          }
          await fs.promises.appendFile(logPath, batch, "utf8");
        } catch (err) {
          for (let i = 0; i < lines; i++) this.noteWriteFailure(err);
        }
      }
    })().finally(() => {
      this.writing = null;
    });
    return this.writing;
  }

  /** Resolves once every recorded entry has been written (or failed). */
  async flush(): Promise<void> {
    while (this.writing || this.queue.length > 0) {
      await (this.writing ?? this.drain());
    }
  }

  private emit(entry: AuditEntry | AuditTransitionEntry): void {
    if (this.logPath) {
      if (this.queue.length >= GovernanceAuditLogger.MAX_QUEUED_LINES) {
        this.noteWriteFailure(new Error("audit write queue full (disk too slow?)"));
      } else {
        this.queue.push(`${JSON.stringify(entry)}\n`);
        void this.drain();
      }
    }

    if (this.webhookUrl) {
      const payload = JSON.stringify(entry);
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.hmacKey) {
        headers["X-Audit-Signature"] = `sha512=${crypto
          .createHmac("sha512", this.hmacKey)
          .update(payload, "utf8")
          .digest("hex")}`;
      }
      void boundedFetch(
        this.webhookUrl,
        { method: "POST", headers, body: payload },
        { timeoutMs: 5_000, maxResponseBytes: 64 * 1024 }
      )
        .then(async (r) => {
          if (!r.ok) this.webhookFailures += 1;
          await r.body?.cancel();
        })
        .catch(() => {
          this.webhookFailures += 1;
        });
    }
  }

  private writeTransition(legacyTip: string): void {
    const base: Omit<AuditTransitionEntry, "entryHash"> = {
      type: "alg-transition",
      alg: AUDIT_HASH_ALG,
      fromAlg: LEGACY_AUDIT_HASH_ALG,
      timestamp: new Date().toISOString(),
      prevHash: legacyTip,
    };
    const entry: AuditTransitionEntry = {
      ...base,
      entryHash: sha512Hex(transitionCanonical(base)),
    };
    this.emit(entry);
    this.lastHash = entry.entryHash;
  }

  record(event: {
    tool: string;
    project: string;
    transport: string;
    args: unknown;
    outcome: "ok" | "error";
    durationMs: number;
    actor?: string;
  }): AuditEntry {
    if (this.pendingTransitionFrom) {
      const legacyTip = this.pendingTransitionFrom;
      this.pendingTransitionFrom = null;
      this.writeTransition(legacyTip);
    }

    const base: Omit<AuditEntry, "entryHash"> = {
      alg: AUDIT_HASH_ALG,
      timestamp: new Date().toISOString(),
      tool: event.tool,
      project: event.project,
      transport: event.transport,
      argsHash: sha512Hex(redactSecrets(JSON.stringify(event.args ?? {}))),
      outcome: event.outcome,
      durationMs: event.durationMs,
      ...(event.actor !== undefined ? { actor: event.actor.slice(0, 128) } : {}),
      prevHash: this.lastHash,
    };
    const entryHash = sha512Hex(entryCanonical(base));
    const entry: AuditEntry = {
      ...base,
      entryHash,
      ...(this.hmacKey ? { mac: auditMac(this.hmacKey, entryHash) } : {}),
    };
    this.lastHash = entry.entryHash;
    this.emit(entry);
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
  traceId?: string | null;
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

export interface RepeatedCallLoop {
  traceId?: string;
  name: string;
  consecutiveCount: number;
}

/** Repeated-call streaks and input growth within one trace, in time order. */
function analyzeTraceSteps(
  traceId: string | undefined,
  observations: ObservationLike[]
): { loops: RepeatedCallLoop[]; inputGrowth: number | null } {
  const sorted = [...observations].sort((a, b) =>
    String(a.startTime ?? "").localeCompare(String(b.startTime ?? ""))
  );
  const loops: RepeatedCallLoop[] = [];
  const inputTokens: number[] = [];
  let prevName = "";
  let streak = 0;
  const endStreak = () => {
    if (streak >= 3) {
      loops.push({ ...(traceId ? { traceId } : {}), name: prevName, consecutiveCount: streak });
    }
  };

  for (const obs of sorted) {
    const name = obs.name ?? obs.type ?? "unnamed";
    if (name === prevName) {
      streak++;
    } else {
      endStreak();
      prevName = name;
      streak = 1;
    }
    const tokens = obs.usage?.input ?? obs.usageDetails?.input;
    if (typeof tokens === "number" && tokens > 0) inputTokens.push(tokens);
  }
  endStreak();

  const inputGrowth =
    inputTokens.length >= 2
      ? Number((inputTokens[inputTokens.length - 1] / Math.max(1, inputTokens[0])).toFixed(2))
      : null;
  return { loops, inputGrowth };
}

/**
 * Loops and context growth are judged within each trace: a time window mixes
 * unrelated requests that often share observation names. Observations without
 * a trace ID are treated as one trace. `contextBlowupRatio` is the largest
 * growth found in any trace.
 */
export function analyzeAgentAnomalies(observations: ObservationLike[]): {
  totalObservations: number;
  tracesAnalyzed: number;
  errorCount: number;
  repeatedCallLoops: RepeatedCallLoop[];
  contextBlowupRatio: number | null;
  findings: string[];
} {
  const byTrace = new Map<string | undefined, ObservationLike[]>();
  for (const obs of observations) {
    const key = obs.traceId ?? undefined;
    const group = byTrace.get(key);
    if (group) group.push(obs);
    else byTrace.set(key, [obs]);
  }

  const errorCount = observations.filter((o) => o.level === "ERROR").length;
  const repeatedCallLoops: RepeatedCallLoop[] = [];
  let contextBlowupRatio: number | null = null;
  let blowupTraceId: string | undefined;
  for (const [traceId, group] of byTrace) {
    const { loops, inputGrowth } = analyzeTraceSteps(traceId, group);
    repeatedCallLoops.push(...loops);
    if (inputGrowth !== null && (contextBlowupRatio === null || inputGrowth > contextBlowupRatio)) {
      contextBlowupRatio = inputGrowth;
      blowupTraceId = traceId;
    }
  }

  const findings: string[] = [];
  if (repeatedCallLoops.length > 0) {
    findings.push(
      `Detected ${repeatedCallLoops.length} repetitive call loop(s): ${repeatedCallLoops
        .map((l) => `${l.name} (${l.consecutiveCount}x${l.traceId ? ` in trace ${l.traceId}` : ""})`)
        .join(", ")}.`
    );
  }
  if (contextBlowupRatio !== null && contextBlowupRatio >= 4) {
    findings.push(
      `Input token context grew ${contextBlowupRatio}x from first to last generation${
        blowupTraceId ? ` in trace ${blowupTraceId}` : ""
      }; consider summarizing tool outputs between steps.`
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
    tracesAnalyzed: byTrace.size,
    errorCount,
    repeatedCallLoops,
    contextBlowupRatio,
    findings,
  };
}

// ---------------------------------------------------------------------------
// 4. Reasoning / Thinking-Token Forensics
// ---------------------------------------------------------------------------

/** Usage keys that count reasoning, e.g. `output_reasoning_tokens`, `reasoning`, `thoughts_token_count`. */
const REASONING_KEY = /(?:^|[_.])(?:reasoning|thinking|thoughts?)(?:_tokens?)?(?:_count)?$/i;

/** Reasoning tokens in a usage map. The same count can appear under two names, so they are not added up. */
export function reasoningTokens(details: Record<string, unknown>): number {
  let max = 0;
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === "number" && Number.isFinite(value) && value > max && REASONING_KEY.test(key)) max = value;
  }
  return max;
}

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
    // `usage.output` on Langfuse v4 already includes the reasoning tokens.
    const output = details.output ?? obs.usage?.output ?? 0;
    totalReasoningTokens += reasoningTokens(details);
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
