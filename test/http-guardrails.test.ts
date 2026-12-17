import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { createHttpApp, hostnameOf, isHostAllowed, isOriginAllowed, type HttpApp } from "../src/http-server.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
import { createLangfuseMcpServer } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";

const TOKEN = "http-guardrails-test-token-0123456789";
const MCP_HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function rpc(method: string, params: unknown = {}, id = 1) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

const INIT_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "test", version: "1.0.0" },
};

/** Raw HTTP request so tests can set any Host / Origin header. */
function rawRequest(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/mcp",
        headers: opts.headers,
        setHost: !(opts.headers && "Host" in opts.headers),
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

interface Harness {
  app: HttpApp;
  port: number;
  registry: LangfuseProjectRegistry;
  close(): Promise<void>;
}

async function startApp(overrides: Partial<ServerConfig>, upstream = "http://127.0.0.1:9"): Promise<Harness> {
  const config: ServerConfig = {
    ...loadConfig({
      LANGFUSE_PUBLIC_KEY: "pk-lf-test",
      LANGFUSE_SECRET_KEY: "sk-lf-test",
      LANGFUSE_BASEURL: upstream,
      LANGFUSE_API_VERSION: "v4",
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: "0",
      MCP_AUTH_TOKEN: TOKEN,
    }),
    ...overrides,
  };
  const registry = new LangfuseProjectRegistry(config);
  const tracer = new SelfTracer({
    enabled: false,
    baseUrl: upstream,
    publicKey: "",
    secretKey: "",
    serviceName: "t",
    serviceVersion: "t",
    transport: "http",
  });
  const app = createHttpApp({
    config,
    registry,
    createMcpServer: () => createLangfuseMcpServer(registry, config, tracer),
    serverName: "mcp-server-langfuse",
    serverVersion: "test",
    log: () => {},
  });
  const { port } = await app.listen();
  return {
    app,
    port,
    registry,
    close: async () => {
      await app.drain(500);
      await registry.shutdownAll();
    },
  };
}

describe("Host / Origin policy helpers", () => {
  const loopback = { allowedHosts: [], allowedOrigins: [], httpHost: "127.0.0.1" };
  const container = { allowedHosts: [], allowedOrigins: [], httpHost: "0.0.0.0" };

  it("parses host names with ports and IPv6", () => {
    assert.equal(hostnameOf("localhost:3080"), "localhost");
    assert.equal(hostnameOf("[::1]:3080"), "::1");
    assert.equal(hostnameOf("Example.COM"), "example.com");
  });

  it("allows only loopback Host values on a loopback bind", () => {
    assert.equal(isHostAllowed("127.0.0.1:3080", loopback), true);
    assert.equal(isHostAllowed("localhost", loopback), true);
    assert.equal(isHostAllowed("evil.example:3080", loopback), false);
    assert.equal(isHostAllowed(undefined, loopback), false);
  });

  it("honours an explicit allowlist and permits any Host on an authenticated 0.0.0.0 bind", () => {
    const listed = { ...container, allowedHosts: ["mcp.example.com"] };
    assert.equal(isHostAllowed("mcp.example.com:443", listed), true);
    assert.equal(isHostAllowed("other.example.com", listed), false);
    assert.equal(isHostAllowed("127.0.0.1:3080", container), true);
  });

  it("rejects foreign browser origins", () => {
    assert.equal(isOriginAllowed(undefined, loopback), true);
    assert.equal(isOriginAllowed("http://localhost:6274", loopback), true);
    assert.equal(isOriginAllowed("https://evil.example", loopback), false);
    assert.equal(isOriginAllowed("null", loopback), false);
    assert.equal(isOriginAllowed("http://localhost:6274", container), false);
    assert.equal(
      isOriginAllowed("https://app.example", { ...container, allowedOrigins: ["https://app.example"] }),
      true
    );
  });
});

describe("HTTP guardrails (stateless)", () => {
  let h: Harness;
  before(async () => {
    h = await startApp({ httpMaxBodyBytes: 4096 });
  });
  after(async () => {
    await h.close();
  });

  it("serves /health with security headers and without upstream details", async () => {
    const res = await rawRequest(h.port, { path: "/health" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.match(String(res.headers["content-security-policy"]), /default-src 'none'/);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.doesNotMatch(res.body, /baseUrl|127\.0\.0\.1:9/);
  });

  it("serves /ready with counts only (M11: no project names or limits disclosed)", async () => {
    const res = await rawRequest(h.port, { path: "/ready" });
    assert.equal(res.status, 200);
    assert.match(res.body, /"circuitsOpen":0/);
    assert.doesNotMatch(res.body, /"project":|maxInflight|default/);
  });

  it("rejects unauthenticated and wrong-token MCP requests", async () => {
    const unauth = await rawRequest(h.port, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rpc("tools/list"),
    });
    assert.equal(unauth.status, 401);
    assert.match(String(unauth.headers["www-authenticate"]), /Bearer/);
    const wrong = await rawRequest(h.port, {
      method: "POST",
      headers: { ...MCP_HEADERS, Authorization: "Bearer nope" },
      body: rpc("tools/list"),
    });
    assert.equal(wrong.status, 401);
  });

  it("rejects a foreign Host header (DNS rebinding)", async () => {
    const res = await rawRequest(h.port, {
      method: "POST",
      headers: { ...MCP_HEADERS, Host: "attacker.example:3080" },
      body: rpc("tools/list"),
    });
    assert.equal(res.status, 403);
    assert.match(res.body, /Host not allowed/);
  });

  it("rejects a foreign Origin header", async () => {
    const res = await rawRequest(h.port, {
      method: "POST",
      headers: { ...MCP_HEADERS, Origin: "https://attacker.example" },
      body: rpc("tools/list"),
    });
    assert.equal(res.status, 403);
    assert.match(res.body, /Origin not allowed/);
  });

  it("rejects bodies over the size limit with 413", async () => {
    const big = rpc("tools/call", { name: "get-prompt", arguments: { name: "x".repeat(10_000) } });
    const res = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: big });
    assert.equal(res.status, 413);
  });

  it("rejects malformed JSON, prototype-pollution keys and oversized batches", async () => {
    const bad = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: "{not json" });
    assert.equal(bad.status, 400);
    const proto = await rawRequest(h.port, {
      method: "POST",
      headers: MCP_HEADERS,
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"__proto__":{"x":1}}}',
    });
    assert.equal(proto.status, 400);
    assert.match(proto.body, /Forbidden key/);
    const batch = JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" })));
    const many = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: batch });
    assert.ok(many.status === 400 || many.status === 413);
  });

  it("answers GET with 405 in stateless mode instead of holding an SSE stream open", async () => {
    const res = await rawRequest(h.port, { method: "GET", headers: MCP_HEADERS });
    assert.equal(res.status, 405);
  });

  it("serves initialize + tools/list with annotations and bounded schemas", async () => {
    const init = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", INIT_PARAMS) });
    assert.equal(init.status, 200);
    assert.match(init.body, /"serverInfo"/);
    const list = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: rpc("tools/list") });
    assert.equal(list.status, 200);
    assert.match(list.body, /"readOnlyHint":true/);
    assert.match(list.body, /"destructiveHint":true/);
    assert.match(list.body, /"maxLength":512/);
  });

  it("turns an upstream failure into an MCP isError result, not a crash", async () => {
    const res = await rawRequest(h.port, {
      method: "POST",
      headers: MCP_HEADERS,
      body: rpc("tools/call", { name: "get-trace", arguments: { traceId: "abc" } }),
    });
    assert.equal(res.status, 200);
    assert.match(res.body, /"isError":true/);
    assert.doesNotMatch(res.body, /\[object (Response|Object)\]/);
    const health = await rawRequest(h.port, { path: "/health" });
    assert.equal(health.status, 200, "server still alive");
  });
});

describe("HTTP guardrails: tool timeout against a hung upstream", () => {
  let upstream: http.Server;
  let upstreamPort = 0;
  let abortedUpstreamRequests = 0;
  let h: Harness;

  before(async () => {
    upstream = http.createServer((req) => {
      // Never respond; count client-side aborts.
      req.socket.on("close", () => abortedUpstreamRequests++);
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upstreamPort = (upstream.address() as { port: number }).port;
    h = await startApp({ toolTimeoutMs: 300, upstreamTimeoutMs: 20_000 }, `http://127.0.0.1:${upstreamPort}`);
  });
  after(async () => {
    await h.close();
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
  });

  it("returns a timeout error within the tool budget and aborts the upstream request", async () => {
    const started = Date.now();
    const res = await rawRequest(h.port, {
      method: "POST",
      headers: MCP_HEADERS,
      body: rpc("tools/call", { name: "list-traces", arguments: {} }),
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.match(res.body, /exceeded its 300 ms execution budget/);
    assert.ok(elapsed < 5000, `took ${elapsed} ms`);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(abortedUpstreamRequests >= 1, "hung upstream request must be aborted");
  });
});

describe("HTTP guardrails (stateful sessions)", () => {
  let h: Harness;
  before(async () => {
    h = await startApp({ httpSessionMode: "stateful", httpMaxSessions: 1, httpSessionIdleMs: 50 });
  });
  after(async () => {
    await h.close();
  });

  it("caps concurrent sessions, evicts idle ones, and 404s evicted session IDs", async () => {
    const first = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", INIT_PARAMS) });
    assert.equal(first.status, 200);
    const sid = String(first.headers["mcp-session-id"] ?? "");
    assert.ok(sid.length > 0, "session id issued");
    assert.equal(h.app.sessions.size, 1);

    // Capacity 1: a second initialize is refused while the first is fresh.
    const second = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", INIT_PARAMS) });
    assert.equal(second.status, 503);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(h.app.sessions.sweep(), 1);
    assert.equal(h.app.sessions.size, 0);

    const stale = await rawRequest(h.port, {
      method: "POST",
      headers: { ...MCP_HEADERS, "Mcp-Session-Id": sid },
      body: rpc("tools/list"),
    });
    assert.equal(stale.status, 404);

    const third = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: rpc("initialize", INIT_PARAMS) });
    assert.equal(third.status, 200, "capacity freed by eviction");
  });

  it("requires a session for non-initialize requests", async () => {
    const res = await rawRequest(h.port, { method: "POST", headers: MCP_HEADERS, body: rpc("tools/list") });
    assert.equal(res.status, 400);
  });
});

describe("startup exposure check", () => {
  it("refuses to start on 0.0.0.0 without a token", async () => {
    const child = spawn(process.execPath, ["./build/src/index.js"], {
      env: {
        PATH: process.env.PATH,
        LANGFUSE_PUBLIC_KEY: "pk-lf-test",
        LANGFUSE_SECRET_KEY: "sk-lf-test",
        MCP_TRANSPORT: "http",
        MCP_HTTP_HOST: "0.0.0.0",
        MCP_HTTP_PORT: "0",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    assert.equal(code, 1);
    assert.match(err, /Refusing to start/);
  });
});
