/**
 * Regression tests for the v2.3.0 security review (REPORT.md item IDs in each
 * describe() title).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { clientIp, expectedAudiences, verifyHttpAuth, type HttpAuthConfig } from "../src/auth.js";
import { checkHttpExposure, loadConfig, type ServerConfig } from "../src/config.js";
import {
  GovernanceAuditLogger,
  HitlApprovalManager,
  verifyAuditChain,
  verifyAuditLogFile,
} from "../src/governance.js";
import { boundedFetch, configureGuardrails, getGuardrailLimits, UpstreamBusyError } from "../src/guardrails.js";
import { createHttpApp, isJsonContentType, MAX_BATCH_SIZE, type HttpApp } from "../src/http-server.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
import { CircuitBreaker } from "../src/resilience.js";
import {
  FIELD_TRUNCATION_MARKER,
  isBlockedMetadataHost,
  serializeSafePayload,
  truncateLongStrings,
} from "../src/security.js";
import { createLangfuseMcpServer, UNTRUSTED_OPEN } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";
import { configureOutput, extractVariables, lintPromptTemplate, okResult } from "../src/utils.js";

const TOKEN = "security-review-test-token-0123456789abcdef";
// Random per run (also keeps secret scanners quiet).
const APPROVAL_SECRET = crypto.randomBytes(32).toString("hex");
const BASE_ENV = {
  LANGFUSE_PUBLIC_KEY: "pk-lf-test",
  LANGFUSE_SECRET_KEY: "sk-lf-test",
  LANGFUSE_API_VERSION: "v4",
};
const MCP_HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};
const rpc = (method: string, params: unknown = {}, id = 1) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

function tracer(): SelfTracer {
  return new SelfTracer({
    enabled: false,
    baseUrl: "http://127.0.0.1:9",
    publicKey: "",
    secretKey: "",
    serviceName: "t",
    serviceVersion: "t",
    transport: "http",
  });
}

function request(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path ?? "/mcp", headers: opts.headers },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** Sends raw bytes (for malformed Host headers Node's client refuses to send). */
function rawSocket(port: number, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(payload));
    let out = "";
    sock.on("data", (d) => (out += d));
    sock.on("close", () => resolve(out));
    sock.on("error", () => resolve(out));
    sock.setTimeout(3000, () => sock.destroy());
  });
}

interface Upstream {
  port: number;
  urls: string[];
  close(): Promise<void>;
}

/** Minimal fake Langfuse API that records every request path. */
async function startUpstream(handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<Upstream> {
  const urls: string[] = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url ?? "");
    if (handler) return handler(req, res);
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end('{"message":"not found"}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    port: (server.address() as { port: number }).port,
    urls,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

function makeConfig(env: Record<string, string>, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return { ...loadConfig({ ...BASE_ENV, ...env }), ...overrides };
}

async function startHttp(
  overrides: Partial<ServerConfig>,
  env: Record<string, string> = {},
  log: (m: string) => void = () => {}
): Promise<{ app: HttpApp; port: number; close(): Promise<void> }> {
  const config = makeConfig(
    {
      LANGFUSE_BASEURL: "http://127.0.0.1:9",
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: "0",
      MCP_AUTH_TOKEN: TOKEN,
      ...env,
    },
    overrides
  );
  const registry = new LangfuseProjectRegistry(config);
  const app = createHttpApp({
    config,
    registry,
    createMcpServer: () => createLangfuseMcpServer(registry, config, tracer()),
    serverName: "mcp-server-langfuse",
    serverVersion: "test",
    log,
  });
  const { port } = await app.listen();
  return {
    app,
    port,
    close: async () => {
      await app.drain(500);
      await registry.shutdownAll();
    },
  };
}

async function inMemoryClient(
  env: Record<string, string>,
  deps: { audit?: GovernanceAuditLogger; approvals?: HitlApprovalManager } = {}
): Promise<{ client: Client; close(): Promise<void> }> {
  const config = makeConfig(env);
  const registry = new LangfuseProjectRegistry(config);
  const server = createLangfuseMcpServer(
    registry,
    config,
    tracer(),
    deps.audit ?? new GovernanceAuditLogger(),
    deps.approvals ?? new HitlApprovalManager(config.approvalSecret)
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      await registry.shutdownAll();
    },
  };
}

const textOf = (r: unknown) =>
  ((r as { content: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("\n");

// ---------------------------------------------------------------------------

describe("C1: malformed Host header cannot crash the HTTP server", () => {
  let h: Awaited<ReturnType<typeof startHttp>>;
  before(async () => {
    h = await startHttp({});
  });
  after(async () => h.close());

  it("answers 'Host: a b' and a missing Host with 4xx and stays up", async () => {
    const spaced = await rawSocket(
      h.port,
      `POST /mcp HTTP/1.1\r\nHost: a b\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`
    );
    assert.match(spaced, /^HTTP\/1\.1 4\d\d/);
    const missing = await rawSocket(h.port, "GET /health HTTP/1.0\r\n\r\n");
    assert.match(missing, /^HTTP\/1\.[01] (200|4\d\d)/);
    const health = await request(h.port, { method: "GET", path: "/health" });
    assert.equal(health.status, 200, "process still serving");
  });
});

describe("H1: prompt template lint is linear time (no ReDoS)", () => {
  it("lints 400 KB adversarial inputs in < 100 ms each", () => {
    const inputs = [
      "{{" + " ".repeat(400_000),
      "{{" + "a\n".repeat(200_000),
      "{{".repeat(200_000),
      "{{ x" + "}".repeat(400_000),
    ];
    for (const input of inputs) {
      const t0 = performance.now();
      lintPromptTemplate(input);
      extractVariables(input);
      const ms = performance.now() - t0;
      assert.ok(ms < 100, `took ${ms.toFixed(1)} ms for input starting ${JSON.stringify(input.slice(0, 6))}`);
    }
  });

  it("keeps lint semantics", () => {
    assert.deepEqual(extractVariables("Hi {{ name }} and {{other_1}} {{1bad}} {{name}}"), ["name", "other_1"]);
    const lint = lintPromptTemplate("ok {{a}} broken {{b\nc}} open {{d");
    assert.equal(lint.valid, false);
    assert.ok(lint.warnings.some((w) => /multiline/.test(w)));
    assert.ok(lint.warnings.some((w) => /unclosed/.test(w)));
    assert.equal(lintPromptTemplate("clean {{a}}").valid, true);
  });
});

describe("H2: memory amplification bounds", () => {
  it("defaults to a 1 MiB HTTP body cap and 8 MiB upstream cap", () => {
    const cfg = makeConfig({});
    assert.equal(cfg.httpMaxBodyBytes, 1024 * 1024);
    assert.equal(cfg.maxUpstreamResponseBytes, 8 * 1024 * 1024);
  });

  it("rejects a 10k-element labels array at validation, before any upstream call", async () => {
    const up = await startUpstream();
    const c = await inMemoryClient({ LANGFUSE_BASEURL: `http://127.0.0.1:${up.port}` });
    try {
      const res = await c.client.callTool({
        name: "list-traces",
        arguments: { tags: Array.from({ length: 10_000 }, () => "x") },
      });
      assert.equal(res.isError, true);
      assert.equal(up.urls.length, 0, "no upstream request was made");
    } finally {
      await c.close();
      await up.close();
    }
  });

  it("truncates oversized string fields before pretty-printing", () => {
    const text = serializeSafePayload({ input: "y".repeat(500_000) }, { redact: true, maxChars: 1000 });
    assert.ok(text.length < 1200, `got ${text.length} chars`);
    const cut = truncateLongStrings({ a: { b: ["q".repeat(5000)] }, n: 1 }, 100) as { a: { b: string[] }; n: number };
    assert.equal(cut.a.b[0], "q".repeat(100) + FIELD_TRUNCATION_MARKER);
    assert.equal(cut.n, 1);
  });
});

describe("H3: exact Content-Type, auth required even on loopback", () => {
  let h: Awaited<ReturnType<typeof startHttp>>;
  before(async () => {
    h = await startHttp({});
  });
  after(async () => h.close());

  it("isJsonContentType accepts only application/json", () => {
    assert.equal(isJsonContentType("application/json"), true);
    assert.equal(isJsonContentType("Application/JSON; charset=utf-8"), true);
    assert.equal(isJsonContentType("text/plain;charset=application/json"), false);
    assert.equal(isJsonContentType("application/json-patch+json"), false);
    assert.equal(isJsonContentType(undefined), false);
  });

  it("rejects CORS-simple text/plain;charset=application/json and a missing Content-Type with 415", async () => {
    const simple = await request(h.port, {
      headers: { ...MCP_HEADERS, "Content-Type": "text/plain;charset=application/json" },
      body: rpc("tools/list"),
    });
    assert.equal(simple.status, 415);
    const { "Content-Type": _ct, ...noCt } = MCP_HEADERS;
    const missing = await request(h.port, { headers: noCt, body: rpc("tools/list") });
    assert.equal(missing.status, 415);
  });

  it("refuses to start HTTP on loopback without auth unless MCP_ALLOW_UNAUTHENTICATED=true", () => {
    const env = { ...BASE_ENV, MCP_TRANSPORT: "http", MCP_HTTP_HOST: "127.0.0.1" };
    assert.match(checkHttpExposure(loadConfig(env)) ?? "", /Refusing to start/);
    assert.equal(checkHttpExposure(loadConfig({ ...env, MCP_ALLOW_UNAUTHENTICATED: "true" })), null);
  });
});

describe("H4: batches are charged per message; upstream fan-out is bounded", () => {
  let h: Awaited<ReturnType<typeof startHttp>>;
  before(async () => {
    h = await startHttp({ rateLimitRpm: 5 });
  });
  after(async () => h.close());

  it("caps batch size at 20", () => {
    assert.equal(MAX_BATCH_SIZE, 20);
  });

  it("a 10-message batch exhausts a 5 rpm bucket and is rejected with 429", async () => {
    const batch = JSON.stringify(
      Array.from({ length: 10 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }))
    );
    const res = await request(h.port, { headers: MCP_HEADERS, body: batch });
    assert.equal(res.status, 429);
  });

  it("limits concurrent outbound requests process-wide", async () => {
    const saved = getGuardrailLimits();
    configureGuardrails({ maxConcurrentUpstream: 3, maxUpstreamQueue: 100 });
    let active = 0;
    let peak = 0;
    const fakeFetch = (async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await Promise.all(
        Array.from({ length: 30 }, () => boundedFetch("http://upstream.test/x", {}, { fetchImpl: fakeFetch }))
      );
      assert.ok(peak <= 3, `peak concurrency ${peak}`);
      configureGuardrails({ maxConcurrentUpstream: 1, maxUpstreamQueue: 0 });
      const slow = boundedFetch("http://upstream.test/x", {}, { fetchImpl: fakeFetch });
      await assert.rejects(
        boundedFetch("http://upstream.test/y", {}, { fetchImpl: fakeFetch }),
        UpstreamBusyError
      );
      await slow;
    } finally {
      configureGuardrails(saved);
    }
  });
});

describe("H5: write approvals are minted out-of-band only", () => {
  it("exposes no model-callable minting tool", async () => {
    const c = await inMemoryClient({ LANGFUSE_BASEURL: "http://127.0.0.1:9" });
    try {
      const { tools } = await c.client.listTools();
      assert.equal(tools.some((t) => t.name === "request-write-approval"), false);
      assert.equal(JSON.stringify(tools).includes("request-write-approval"), false, "no stale references");
      assert.equal(tools.length, 30);
    } finally {
      await c.close();
    }
  });

  it("blocks gated writes without a token and accepts a CLI-minted token exactly once", async () => {
    const up = await startUpstream((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "s1" }));
    });
    const env = {
      LANGFUSE_BASEURL: `http://127.0.0.1:${up.port}`,
      MCP_REQUIRE_WRITE_APPROVAL: "true",
      MCP_APPROVAL_SECRET: APPROVAL_SECRET,
    };
    const c = await inMemoryClient(env);
    try {
      const args = { traceId: "t1", name: "quality", value: 1 };
      const blocked = await c.client.callTool({ name: "create-score", arguments: args });
      assert.equal(blocked.isError, true);
      assert.match(textOf(blocked), /approve\.js/);
      assert.equal(up.urls.length, 0);

      const cli = spawnSync(
        process.execPath,
        [path.resolve("build/src/approve.js"), "--action", "create-score", "--target", "default:t1:quality"],
        { env: { ...process.env, MCP_APPROVAL_SECRET: APPROVAL_SECRET }, encoding: "utf8" }
      );
      assert.equal(cli.status, 0, cli.stderr);
      const { approvalToken } = JSON.parse(cli.stdout) as { approvalToken: string };

      const wrongTarget = await c.client.callTool({
        name: "create-score",
        arguments: { ...args, traceId: "t2", approvalToken },
      });
      assert.equal(wrongTarget.isError, true, "token bound to target");
      const ok = await c.client.callTool({ name: "create-score", arguments: { ...args, approvalToken } });
      assert.notEqual(ok.isError, true, textOf(ok));
      const replay = await c.client.callTool({ name: "create-score", arguments: { ...args, approvalToken } });
      assert.equal(replay.isError, true, "single use");
    } finally {
      await c.close();
      await up.close();
    }
  });

  it("refuses to start with approvals on but no dedicated secret, or a secret equal to the auth token", () => {
    assert.match(
      checkHttpExposure(loadConfig({ ...BASE_ENV, MCP_REQUIRE_WRITE_APPROVAL: "true" })) ?? "",
      /MCP_APPROVAL_SECRET/
    );
    assert.match(
      checkHttpExposure(
        loadConfig({
          ...BASE_ENV,
          MCP_REQUIRE_WRITE_APPROVAL: "true",
          MCP_APPROVAL_SECRET: APPROVAL_SECRET,
          MCP_AUTH_TOKEN: APPROVAL_SECRET,
        })
      ) ?? "",
      /must differ/
    );
  });

  it("rejects forged, tampered, expired and oversize tokens", () => {
    const mgr = new HitlApprovalManager(APPROVAL_SECRET);
    const other = new HitlApprovalManager("another-secret-0123456789-0123456789");
    const forged = other.issue("create-prompt", "default:x").approvalToken;
    assert.equal(mgr.consume(forged, "create-prompt", "default:x"), false);
    const t = mgr.issue("create-prompt", "default:x").approvalToken;
    const [v, body, mac] = t.split(".");
    const tampered = `${v}.${body.slice(0, -2)}AA.${mac}`;
    assert.equal(mgr.consume(tampered, "create-prompt", "default:x"), false);
    assert.equal(mgr.consume("x".repeat(10_000), "create-prompt", "default:x"), false);
    assert.throws(() => mgr.issue("a", "t".repeat(5000)));
    const realNow = Date.now;
    const expiring = mgr.issue("a", "b", 1).approvalToken;
    Date.now = () => realNow() + 5000;
    try {
      assert.equal(mgr.consume(expiring, "a", "b"), false);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("H6 / M2: OAuth audience, time claims, fail-closed JWKS", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", alg: "RS384" };
  let jwks: Upstream;

  const sign = (claims: Record<string, unknown>, alg = "RS384") => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${enc({ alg, kid: "k1", typ: "JWT" })}.${enc(claims)}`;
    const sig = crypto.sign("SHA384", Buffer.from(input), privateKey).toString("base64url");
    return `${input}.${sig}`;
  };
  const fakeReq = (token: string) =>
    ({ headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: "10.0.0.1" } }) as unknown as http.IncomingMessage;

  before(async () => {
    jwks = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
  });
  after(async () => jwks.close());

  const cfg = (): HttpAuthConfig => ({
    oauthIssuer: "https://idp.example",
    oauthJwksUri: `http://127.0.0.1:${jwks.port}/jwks`,
    publicUrl: "https://mcp.example.com",
    httpPath: "/mcp",
  });
  const now = () => Math.floor(Date.now() / 1000);

  it("defaults the audience to the MCP resource URL", () => {
    assert.deepEqual(expectedAudiences(cfg()), ["https://mcp.example.com/mcp", "https://mcp.example.com"]);
    assert.deepEqual(expectedAudiences({ ...cfg(), publicUrl: undefined }), []);
  });

  it("accepts a correct token and rejects wrong audience, missing audience, future nbf and expiry", async () => {
    const good = { iss: "https://idp.example", aud: "https://mcp.example.com/mcp", exp: now() + 300, sub: "u1" };
    assert.equal((await verifyHttpAuth(fakeReq(sign(good)), cfg())).authorized, true);
    assert.equal((await verifyHttpAuth(fakeReq(sign({ ...good, aud: "https://other-app" })), cfg())).authorized, false);
    const { aud: _a, ...noAud } = good;
    assert.equal((await verifyHttpAuth(fakeReq(sign(noAud)), cfg())).authorized, false);
    assert.equal((await verifyHttpAuth(fakeReq(sign({ ...good, nbf: now() + 3600 })), cfg())).authorized, false);
    assert.equal((await verifyHttpAuth(fakeReq(sign({ ...good, exp: now() - 3600 })), cfg())).authorized, false);
    assert.equal((await verifyHttpAuth(fakeReq(sign({ ...good, exp: now() - 10 })), cfg())).authorized, true, "skew");
  });

  it("rejects a token whose alg does not match the JWK's pinned alg", async () => {
    const good = { iss: "https://idp.example", aud: "https://mcp.example.com/mcp", exp: now() + 300 };
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const input = `${enc({ alg: "RS512", kid: "k1" })}.${enc(good)}`;
    const sig = crypto.sign("SHA512", Buffer.from(input), privateKey).toString("base64url");
    assert.equal((await verifyHttpAuth(fakeReq(`${input}.${sig}`), cfg())).authorized, false);
  });

  it("fails closed when JWKS is unreachable, even with trustProxyJwt set", async () => {
    const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({ iss: "https://idp.example", aud: "https://mcp.example.com/mcp", exp: now() + 300 })
    ).toString("base64url")}.x`;
    const res = await verifyHttpAuth(fakeReq(unsigned), {
      ...cfg(),
      oauthJwksUri: "http://127.0.0.1:9/jwks",
      trustProxyJwt: true,
    });
    assert.equal(res.authorized, false);
  });

  it("refuses OAuth without an audience and JWKS combined with trustProxyJwt at startup", () => {
    const env = { ...BASE_ENV, MCP_TRANSPORT: "http", MCP_OAUTH_ISSUER: "https://idp.example" };
    assert.match(checkHttpExposure(loadConfig(env)) ?? "", /audience/i);
    assert.match(
      checkHttpExposure(
        loadConfig({
          ...env,
          MCP_PUBLIC_URL: "https://mcp.example.com",
          MCP_OAUTH_JWKS_URI: "https://idp.example/jwks",
          MCP_TRUST_PROXY_JWT: "true",
        })
      ) ?? "",
      /mutually exclusive/
    );
  });
});

describe("M1: X-Forwarded-For is trusted only with MCP_TRUST_PROXY", () => {
  const req = {
    headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
    socket: { remoteAddress: "172.18.0.5" },
  } as unknown as http.IncomingMessage;

  it("ignores XFF by default and uses it when trusted", () => {
    assert.equal(clientIp(req, false), "172.18.0.5");
    assert.equal(clientIp(req, true), "203.0.113.9");
    assert.equal(makeConfig({}).trustProxy, false);
    assert.equal(makeConfig({ MCP_TRUST_PROXY: "true" }).trustProxy, true);
  });
});

describe("M6: circuit breaker HALF_OPEN admits a single probe", () => {
  it("fails concurrent callers fast while the probe runs", async () => {
    const cb = new CircuitBreaker(1, 10);
    await assert.rejects(cb.execute(() => Promise.reject(new TypeError("fetch failed"))));
    await new Promise((r) => setTimeout(r, 20));
    let release!: () => void;
    const probe = cb.execute(() => new Promise<number>((r) => (release = () => r(1))));
    await assert.rejects(cb.execute(async () => 2), /probe is in flight/);
    release();
    assert.equal(await probe, 1);
    assert.equal(cb.getState(), "CLOSED");
  });
});

describe("M7: path parameters are URL-encoded before reaching the upstream", () => {
  it("never sends a raw '../' or '?' from a user-supplied ID", async () => {
    const up = await startUpstream();
    const c = await inMemoryClient({ LANGFUSE_BASEURL: `http://127.0.0.1:${up.port}` });
    try {
      await c.client.callTool({ name: "get-trace", arguments: { traceId: "../projects?x=1" } });
      await c.client.callTool({ name: "get-session", arguments: { sessionId: "../../admin" } });
      await c.client.callTool({ name: "list-dataset-runs", arguments: { datasetName: "../x?y" } });
      assert.ok(up.urls.length > 0);
      for (const u of up.urls) {
        const pathname = u.split("?")[0];
        assert.doesNotMatch(pathname, /\/\.\.\//, `raw traversal in ${u}`);
        assert.doesNotMatch(pathname, /\/projects$|\/admin$/, `escaped path in ${u}`);
      }
    } finally {
      await c.close();
      await up.close();
    }
  });
});

describe("M8: Langfuse content is delimited as untrusted; resources honour the allowlist", () => {
  it("wraps read-tool output in untrusted-data delimiters", async () => {
    const up = await startUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ name: "p", labels: ["x"], versions: [1] }], meta: { totalItems: 1 } }));
    });
    const c = await inMemoryClient({ LANGFUSE_BASEURL: `http://127.0.0.1:${up.port}` });
    try {
      const res = await c.client.callTool({ name: "get-prompts", arguments: {} });
      assert.notEqual(res.isError, true, textOf(res));
      assert.ok(textOf(res).startsWith(UNTRUSTED_OPEN));
    } finally {
      await c.close();
      await up.close();
    }
  });

  it("hides resources not in MCP_ENABLED_TOOLS", async () => {
    const c = await inMemoryClient({ LANGFUSE_BASEURL: "http://127.0.0.1:9", MCP_ENABLED_TOOLS: "list-prompts" });
    try {
      const { resources } = await c.client.listResources();
      const { resourceTemplates } = await c.client.listResourceTemplates();
      assert.equal(resources.length + resourceTemplates.length, 0);
    } finally {
      await c.close();
    }
  });
});

describe("M9: keyed audit chain, actor, signed webhook, surfaced failures", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-m9-"));
  const ev = (tool: string, actor?: string) => ({
    tool,
    project: "default",
    transport: "http",
    args: { a: 1 },
    outcome: "ok" as const,
    durationMs: 1,
    actor,
  });

  it("MACs entries with MCP_AUDIT_HMAC_KEY so a rewritten history fails verification", async () => {
    const logPath = path.join(dir, "keyed.jsonl");
    const key = "audit-key-0123456789-0123456789";
    const logger = new GovernanceAuditLogger(logPath, undefined, key);
    logger.record(ev("t1", "client-abc"));
    logger.record(ev("t2", "client-abc"));
    await logger.flush();
    assert.equal(verifyAuditLogFile(logPath, { hmacKey: key }).valid, true);
    assert.equal(verifyAuditLogFile(logPath, { hmacKey: "wrong-key" }).valid, false);
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines[0].actor, "client-abc");
    // An attacker with file access rewrites entry 0 and recomputes the
    // SHA-512 chain without the key: unkeyed verification passes, keyed fails.
    const forger = new GovernanceAuditLogger();
    const f1 = forger.record({ ...ev("forged", "client-abc") });
    const f2 = forger.record({ ...ev("t2", "client-abc") });
    assert.equal(verifyAuditChain([f1, f2]).valid, true);
    assert.equal(verifyAuditChain([f1, f2], { hmacKey: key }).valid, false);
  });

  it("binds the actor into the entry hash", () => {
    const logger = new GovernanceAuditLogger();
    const e = logger.record(ev("t", "alice"));
    assert.equal(verifyAuditChain([e]).valid, true);
    assert.equal(verifyAuditChain([{ ...e, actor: "mallory" }]).valid, false);
  });

  it("signs webhook deliveries with HMAC-SHA-512", async () => {
    const key = "audit-key-0123456789-0123456789";
    let resolveHit!: (v: { sig: string; body: string }) => void;
    const hit = new Promise<{ sig: string; body: string }>((r) => (resolveHit = r));
    const hook = await startUpstream((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        resolveHit({ sig: String(req.headers["x-audit-signature"]), body });
        res.end("ok");
      });
    });
    try {
      new GovernanceAuditLogger(undefined, `http://127.0.0.1:${hook.port}/hook`, key).record(ev("t"));
      const { sig, body } = await hit;
      const want = `sha512=${crypto.createHmac("sha512", key).update(body).digest("hex")}`;
      assert.equal(sig, want);
    } finally {
      await hook.close();
    }
  });

  it("L8/M9: writes asynchronously and counts write failures instead of swallowing them", async () => {
    const blocker = path.join(dir, "not-a-dir");
    fs.writeFileSync(blocker, "x");
    const logger = new GovernanceAuditLogger(path.join(blocker, "audit.jsonl"));
    const origError = console.error;
    console.error = () => {};
    try {
      logger.record(ev("t"));
      assert.equal(logger.writeFailures, 0, "record() returns before any disk I/O");
      await logger.flush();
    } finally {
      console.error = origError;
    }
    assert.equal(logger.writeFailures, 1);
  });

  it("audits prompts/list and resource reads, not only tools", async () => {
    const logPath = path.join(dir, "prompts.jsonl");
    const audit = new GovernanceAuditLogger(logPath);
    const c = await inMemoryClient({ LANGFUSE_BASEURL: "http://127.0.0.1:9" }, { audit });
    try {
      await c.client.listPrompts().catch(() => {});
      await c.client.readResource({ uri: "langfuse://health" }).catch(() => {});
    } finally {
      await c.close();
    }
    await audit.flush();
    const tools = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).tool as string);
    assert.ok(tools.includes("prompts/list"), tools.join(","));
    assert.ok(tools.some((t) => t.startsWith("resource ")), tools.join(","));
  });

  it("logs rejected auth as a throttled security event without the credential", async () => {
    const lines: string[] = [];
    const h = await startHttp({}, {}, (m) => lines.push(m));
    try {
      await request(h.port, {
        headers: { ...MCP_HEADERS, Authorization: "Bearer wrong-secret-value" },
        body: rpc("tools/list"),
      });
      await request(h.port, { headers: { ...MCP_HEADERS, Authorization: "Bearer x" }, body: rpc("tools/list") });
    } finally {
      await h.close();
    }
    const events = lines.filter((l) => l.includes("security_event=auth_rejected"));
    assert.equal(events.length, 1, "throttled to one line");
    assert.ok(!lines.join("\n").includes("wrong-secret-value"));
  });

  it("audit-cnsa2-posture reports WARN when the chain is unkeyed", async () => {
    const c = await inMemoryClient({ LANGFUSE_BASEURL: "http://127.0.0.1:9" });
    try {
      const res = await c.client.callTool({ name: "audit-cnsa2-posture", arguments: {} });
      assert.match(textOf(res), /Unkeyed: set MCP_AUDIT_HMAC_KEY/);
    } finally {
      await c.close();
    }
  });
});

describe("Low-severity items", () => {
  it("L1: okResult honours MCP_REDACT_SECRETS / MCP_MAX_RESPONSE_CHARS globally", () => {
    try {
      configureOutput({ redact: true, maxChars: 200 });
      const t = (okResult({ s: "z".repeat(5000) }).content[0] as { text: string }).text;
      assert.ok(t.length < 400, `len ${t.length}`);
    } finally {
      configureOutput({ redact: true, maxChars: 64_000 });
    }
  });

  it("L3: blocks IPv4-mapped IPv6 and IPv6 IMDS metadata addresses", () => {
    assert.equal(isBlockedMetadataHost("http://[::ffff:169.254.169.254]/"), true);
    assert.equal(isBlockedMetadataHost("http://[fd00:ec2::254]/"), true);
    assert.equal(isBlockedMetadataHost("https://hooks.example.com/"), false);
  });

  it("L4: the configured default label is protected, not only 'production'", () => {
    const cfg = makeConfig({ LANGFUSE_DEFAULT_LABEL: "live", MCP_PROTECTED_LABELS: "Stable" });
    assert.ok(cfg.protectedLabels.includes("production"));
    assert.ok(cfg.protectedLabels.includes("live"));
    assert.ok(cfg.protectedLabels.includes("stable"));
  });

  it("L5: package metadata points at the maintained fork", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
    assert.match(JSON.stringify(pkg.repository), /davejroy\/mcp-server-langfuse/);
  });

  it("L7: approval signing key is never derived from MCP_AUTH_TOKEN", () => {
    const cfg = makeConfig({ MCP_AUTH_TOKEN: TOKEN });
    assert.equal(cfg.approvalSecret, undefined);
    const fromToken = new HitlApprovalManager(TOKEN).issue("a", "b").approvalToken;
    assert.equal(new HitlApprovalManager(cfg.approvalSecret).consume(fromToken, "a", "b"), false);
  });
});
