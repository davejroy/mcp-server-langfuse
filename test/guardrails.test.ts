import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { after, describe, it } from "node:test";
import { timingSafeTokenEqual, verifyHttpAuth } from "../src/auth.js";
import { checkHttpExposure, loadConfig } from "../src/config.js";
import { HitlApprovalManager } from "../src/governance.js";
import {
  assertSafeJsonValue,
  boundedFetch,
  capToolResultSize,
  installProcessGuards,
  ResponseTooLargeError,
  runWithTimeout,
  ToolTimeoutError,
  TRUNCATION_MARKER,
  UnsafeInputError,
  UpstreamTimeoutError,
} from "../src/guardrails.js";
import { CircuitBreaker, isUpstreamFailure, TokenBucketRateLimiter } from "../src/resilience.js";
import { SessionManager } from "../src/sessions.js";
import { describeErrorSync, errorResult } from "../src/utils.js";

/** A fetch that never answers until its signal aborts. */
const hangingFetch = ((_: unknown, init?: RequestInit) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
  })) as typeof fetch;

describe("tool execution timeout", () => {
  it("rejects with ToolTimeoutError and aborts upstream fetches started by the tool", async () => {
    let upstreamAborted = false;
    const fetchImpl = ((input: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        upstreamAborted = true;
      });
      return hangingFetch(input as string, init);
    }) as typeof fetch;

    const started = Date.now();
    await assert.rejects(
      runWithTimeout("slow-tool", 100, () =>
        boundedFetch("http://upstream.invalid/x", {}, { fetchImpl, timeoutMs: 10_000 })
      ),
      (err: unknown) => err instanceof ToolTimeoutError && /slow-tool/.test(err.message)
    );
    assert.ok(Date.now() - started < 2000, "deadline must be enforced promptly");
    await new Promise((r) => setImmediate(r));
    assert.equal(upstreamAborted, true, "the in-flight upstream fetch must be aborted");
  });

  it("settles by the deadline even if the handler ignores the signal", async () => {
    await assert.rejects(
      runWithTimeout("stubborn", 50, () => new Promise(() => {})),
      ToolTimeoutError
    );
  });

  it("propagates client cancellation through the parent signal", async () => {
    const parent = new AbortController();
    const p2 = runWithTimeout(
      "cancellable",
      10_000,
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("client cancelled")))
        ),
      parent.signal
    );
    parent.abort();
    await assert.rejects(p2, /client cancelled/);
  });
});

describe("boundedFetch", () => {
  it("times out a hung upstream with UpstreamTimeoutError", async () => {
    // AbortSignal.timeout() timers are unref'd; a real socket would keep the
    // event loop alive, so hold it open for the duration of this test.
    const keepAlive = setInterval(() => {}, 1000);
    after(() => clearInterval(keepAlive));
    await assert.rejects(
      boundedFetch("http://upstream.invalid/slow", {}, { fetchImpl: hangingFetch, timeoutMs: 50 }),
      UpstreamTimeoutError
    );
  });

  it("refuses a declared Content-Length over the cap", async () => {
    const fetchImpl = (async () =>
      new Response("x".repeat(10), { headers: { "content-length": "999999999" } })) as typeof fetch;
    await assert.rejects(
      boundedFetch("http://upstream.invalid/big", {}, { fetchImpl, maxResponseBytes: 1024 }),
      ResponseTooLargeError
    );
  });

  it("errors while streaming once the body crosses the cap", async () => {
    const big = new Uint8Array(4096);
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < 4; i++) c.enqueue(big);
            c.close();
          },
        })
      )) as typeof fetch;
    const res = await boundedFetch("http://upstream.invalid/stream", {}, { fetchImpl, maxResponseBytes: 5000 });
    await assert.rejects(res.text(), ResponseTooLargeError);
  });

  it("passes small bodies through unchanged, keeping status and url", async () => {
    const fetchImpl = (async () => new Response('{"ok":true}', { status: 201 })) as typeof fetch;
    const res = await boundedFetch("http://upstream.invalid/ok", {}, { fetchImpl });
    assert.equal(res.status, 201);
    assert.equal(res.url, "http://upstream.invalid/ok");
    assert.deepEqual(await res.json(), { ok: true });
  });
});

describe("response truncation", () => {
  it("caps total tool result text and appends a marker", () => {
    const result = capToolResultSize(
      { content: [{ type: "text", text: "a".repeat(10_000) }] },
      4000
    );
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(text.length < 4300);
    assert.ok(text.includes(TRUNCATION_MARKER));
  });

  it("leaves small results untouched", () => {
    const input = { content: [{ type: "text", text: "hello" }] };
    assert.equal(capToolResultSize(input, 4000), input);
  });
});

describe("untrusted JSON checks", () => {
  it("rejects prototype-pollution keys from JSON.parse", () => {
    assert.throws(
      () => assertSafeJsonValue(JSON.parse('{"a":{"__proto__":{"polluted":true}}}')),
      UnsafeInputError
    );
    assert.throws(() => assertSafeJsonValue({ constructor: { prototype: {} } }), UnsafeInputError);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("rejects excessive nesting without recursing", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    assert.throws(() => assertSafeJsonValue(deep, { maxDepth: 32 }), /depth/);
  });

  it("rejects oversized strings and arrays", () => {
    assert.throws(() => assertSafeJsonValue("x".repeat(20), { maxStringLength: 10 }), /exceeds/);
    assert.throws(() => assertSafeJsonValue(new Array(20).fill(0), { maxArrayLength: 10 }), /exceeds/);
  });
});

describe("errorResult never stringifies to [object ...]", () => {
  it("renders a thrown fetch Response with status, path and SDK error body", () => {
    const res = new Response("not found", { status: 404, statusText: "Not Found" });
    Object.defineProperty(res, "url", {
      value: "https://lf.example/api/public/traces/abc?secret=x",
    });
    (res as unknown as { error: unknown }).error = { message: "trace missing" };
    const out = errorResult("Failed", res);
    const text = (out.content[0] as { text: string }).text;
    assert.equal(out.isError, true);
    assert.doesNotMatch(text, /\[object Response\]/);
    assert.match(text, /HTTP 404 Not Found from https:\/\/lf\.example\/api\/public\/traces\/abc/);
    assert.match(text, /trace missing/);
    assert.doesNotMatch(text, /secret=x/);
  });

  it("serializes plain objects and redacts secrets", () => {
    const text = describeErrorSync({ code: 42, key: "sk-lf-abcdef123456" });
    assert.doesNotMatch(text, /\[object Object\]/);
    const out = errorResult("ctx", { key: "sk-lf-abcdef123456" });
    assert.match((out.content[0] as { text: string }).text, /REDACTED_LANGFUSE_SECRET/);
  });
});

describe("process guards", () => {
  it("survives unhandledRejection and exits(1) after graceful shutdown on uncaughtException", async () => {
    const proc = new EventEmitter();
    const logs: string[] = [];
    const exits: number[] = [];
    let fatalCalls = 0;
    const remove = installProcessGuards({
      proc,
      shutdownDeadlineMs: 1000,
      log: (m) => logs.push(m),
      exit: (c) => exits.push(c),
      onFatal: async () => {
        fatalCalls++;
      },
    });

    proc.emit("unhandledRejection", new Error("stray sk-lf-supersecret999"));
    assert.equal(exits.length, 0, "unhandled rejection must not exit");
    assert.ok(logs.some((l) => l.includes("unhandledRejection")));
    assert.ok(!logs.join("\n").includes("sk-lf-supersecret999"), "secrets are redacted in logs");

    proc.emit("uncaughtException", new Error("boom"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fatalCalls, 1);
    assert.deepEqual(exits, [1]);
    remove();
  });

  it("forces exit when graceful shutdown exceeds its deadline", async () => {
    const proc = new EventEmitter();
    const exits: number[] = [];
    installProcessGuards({
      proc,
      shutdownDeadlineMs: 30,
      log: () => {},
      exit: (c) => exits.push(c),
      onFatal: () => new Promise(() => {}),
    });
    proc.emit("uncaughtException", new Error("boom"));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(exits, [1]);
  });

  it("a real process keeps running after an unhandled rejection", async () => {
    const script = `
      import { installProcessGuards } from "./build/src/guardrails.js";
      installProcessGuards({ shutdownDeadlineMs: 500, onFatal: async () => {} });
      Promise.reject(new Error("unhandled"));
      setTimeout(() => { console.log("still-alive"); process.exit(0); }, 100);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    assert.equal(code, 0, err);
    assert.match(out, /still-alive/);
    assert.match(err, /unhandledRejection/);
  });
});

describe("rate limiter memory bounds", () => {
  it("prunes fully refilled buckets", () => {
    const rl = new TokenBucketRateLimiter(60);
    for (let i = 0; i < 500; i++) rl.consume(`client-${i}`, 0);
    assert.equal(rl.size, 500);
    assert.equal(rl.prune(61_000), 500);
    assert.equal(rl.size, 0);
  });

  it("prunes automatically during consume and enforces a hard cap", () => {
    const rl = new TokenBucketRateLimiter(60, 100, 50);
    for (let i = 0; i < 1000; i++) rl.consume(`k${i}`, 0);
    assert.ok(rl.size <= 100, `size ${rl.size} must stay under cap`);
    // Later traffic triggers pruning of stale buckets.
    for (let i = 0; i < 50; i++) rl.consume("late", 120_000);
    assert.ok(rl.size <= 2);
  });

  it("still rate-limits a single client", () => {
    const rl = new TokenBucketRateLimiter(2);
    assert.equal(rl.consume("a", 0).allowed, true);
    assert.equal(rl.consume("a", 0).allowed, true);
    assert.equal(rl.consume("a", 0).allowed, false);
  });
});

describe("session manager", () => {
  const closable = () => {
    const s = { closed: false, close: () => void (s.closed = true) };
    return s;
  };

  it("evicts idle sessions and closes them", () => {
    let now = 0;
    const mgr = new SessionManager<ReturnType<typeof closable>>(10, 1000, () => now);
    const s = closable();
    assert.equal(mgr.tryReserve(), true);
    mgr.add("s1", "alice", s);
    now = 500;
    assert.equal(mgr.get("s1", "alice"), s);
    now = 1400;
    assert.equal(mgr.sweep(), 0, "touched at 500, idle only 900 ms");
    now = 2600;
    assert.equal(mgr.sweep(), 1);
    assert.equal(mgr.size, 0);
    assert.equal(s.closed, true);
  });

  it("refuses new sessions at capacity and counts reservations", () => {
    const mgr = new SessionManager<ReturnType<typeof closable>>(2, 60_000);
    assert.equal(mgr.tryReserve(), true);
    mgr.add("a", "p", closable());
    assert.equal(mgr.tryReserve(), true);
    assert.equal(mgr.tryReserve(), false, "reservation in progress counts toward capacity");
    mgr.release();
    assert.equal(mgr.tryReserve(), true);
  });

  it("binds sessions to the creating principal", () => {
    const mgr = new SessionManager<ReturnType<typeof closable>>(2, 60_000);
    mgr.tryReserve();
    mgr.add("a", "alice", closable());
    assert.equal(mgr.get("a", "mallory"), "forbidden");
  });
});

describe("circuit breaker failure classification", () => {
  it("does not open on client 4xx errors", async () => {
    const cb = new CircuitBreaker(2, 60_000);
    for (let i = 0; i < 5; i++) {
      await assert.rejects(cb.execute(() => Promise.reject(Object.assign(new Error("nf"), { status: 404 }))));
    }
    assert.equal(cb.getState(), "CLOSED");
  });

  it("opens on 5xx / network failures", async () => {
    const cb = new CircuitBreaker(2, 60_000);
    await assert.rejects(cb.execute(() => Promise.reject(Object.assign(new Error("x"), { status: 503 }))));
    await assert.rejects(cb.execute(() => Promise.reject(new TypeError("fetch failed"))));
    assert.equal(cb.getState(), "OPEN");
    await assert.rejects(cb.execute(async () => 1), /circuit breaker is OPEN/);
  });

  it("classifies errors", () => {
    assert.equal(isUpstreamFailure({ status: 400 }), false);
    assert.equal(isUpstreamFailure({ status: 429 }), true);
    assert.equal(isUpstreamFailure(new ToolTimeoutError("t", 1)), false);
    assert.equal(isUpstreamFailure(new UpstreamTimeoutError(1)), true);
  });
});

describe("HITL approvals", () => {
  it("caps outstanding tokens and consumes single-use", () => {
    const mgr = new HitlApprovalManager("seed");
    const first = mgr.issue("create-prompt", "default:x");
    for (let i = 0; i < HitlApprovalManager.MAX_PENDING + 50; i++) mgr.issue("a", String(i));
    assert.ok(mgr.pendingCount <= HitlApprovalManager.MAX_PENDING);
    assert.equal(mgr.consume(first.approvalToken, "create-prompt", "default:x"), false, "oldest evicted");
    const t = mgr.issue("create-prompt", "default:y");
    assert.equal(mgr.consume(t.approvalToken, "create-prompt", "default:other"), false);
    const t2 = mgr.issue("create-prompt", "default:y");
    assert.equal(mgr.consume(t2.approvalToken, "create-prompt", "default:y"), true);
    assert.equal(mgr.consume(t2.approvalToken, "create-prompt", "default:y"), false, "single use");
  });
});

describe("HTTP exposure policy and limits config", () => {
  const base = { LANGFUSE_PUBLIC_KEY: "pk-lf-x", LANGFUSE_SECRET_KEY: "sk-lf-x", MCP_TRANSPORT: "http" };

  it("refuses non-loopback HTTP without auth", () => {
    assert.match(checkHttpExposure(loadConfig({ ...base, MCP_HTTP_HOST: "0.0.0.0" })) ?? "", /Refusing/);
  });

  it("allows the container case (0.0.0.0 + token), loopback without token, and the explicit override", () => {
    assert.equal(checkHttpExposure(loadConfig({ ...base, MCP_HTTP_HOST: "0.0.0.0", MCP_AUTH_TOKEN: "t" })), null);
    assert.equal(checkHttpExposure(loadConfig({ ...base, MCP_HTTP_HOST: "127.0.0.1" })), null);
    assert.equal(
      checkHttpExposure(
        loadConfig({ ...base, MCP_HTTP_HOST: "0.0.0.0", MCP_ALLOW_UNAUTHENTICATED_NONLOOPBACK: "true" })
      ),
      null
    );
  });

  it("validates guardrail env vars and applies defaults", () => {
    const cfg = loadConfig(base);
    assert.equal(cfg.toolTimeoutMs, 60_000);
    assert.equal(cfg.upstreamTimeoutMs, 30_000);
    assert.equal(cfg.httpSessionMode, "stateless");
    assert.throws(() => loadConfig({ ...base, MCP_TOOL_TIMEOUT_MS: "5" }), /MCP_TOOL_TIMEOUT_MS/);
    assert.throws(() => loadConfig({ ...base, MCP_HTTP_SESSION_MODE: "sticky" }), /SESSION_MODE/);
  });
});

describe("bearer auth constant-time path", () => {
  it("always runs crypto.timingSafeEqual, including on length mismatch", () => {
    const original = crypto.timingSafeEqual;
    let calls = 0;
    (crypto as { timingSafeEqual: typeof original }).timingSafeEqual = ((a, b) => {
      calls++;
      return original(a, b);
    }) as typeof original;
    try {
      assert.equal(timingSafeTokenEqual("short", "a-much-longer-expected-token"), false);
      assert.equal(timingSafeTokenEqual("same-length-tokenX", "same-length-tokenY"), false);
      assert.equal(timingSafeTokenEqual("exact", "exact"), true);
      assert.equal(calls, 3);
    } finally {
      (crypto as { timingSafeEqual: typeof original }).timingSafeEqual = original;
    }
  });

  it("rejects missing, malformed and wrong tokens; accepts the right one", async () => {
    const cfg = { authToken: "correct-token-value", httpPath: "/mcp" };
    const req = (authorization?: string) =>
      ({
        headers: authorization ? { authorization } : {},
        socket: { remoteAddress: "127.0.0.1" },
      }) as unknown as import("node:http").IncomingMessage;
    assert.equal((await verifyHttpAuth(req(), cfg)).authorized, false);
    assert.equal((await verifyHttpAuth(req("Basic abc"), cfg)).authorized, false);
    assert.equal((await verifyHttpAuth(req("Bearer wrong"), cfg)).authorized, false);
    assert.equal((await verifyHttpAuth(req("Bearer correct-token-value"), cfg)).authorized, true);
  });
});
