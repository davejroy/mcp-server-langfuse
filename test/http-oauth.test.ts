/**
 * OAuth scopes and in-chat approval over real Streamable HTTP, driven by the
 * official MCP client against a local fake Langfuse + identity provider.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { clearJwksCache } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { createHttpApp, type HttpApp } from "../src/http-server.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
import { createLangfuseMcpServer } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";

const ISSUER = "https://idp.example.test";
const AUD = "https://mcp.example.test/mcp";
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-384" });
const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", alg: "ES384" };

function token(scope?: string): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ alg: "ES384", kid: "k1" })}.${enc({ iss: ISSUER, aud: AUD, sub: "alice", exp: now + 600, scope })}`;
  const sig = crypto.sign("SHA384", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${sig.toString("base64url")}`;
}

describe("OAuth scopes over HTTP (stateful)", () => {
  const upstreamCalls: string[] = [];
  let upstream: http.Server;
  let app: HttpApp;
  let url: URL;

  before(async () => {
    clearJwksCache();
    upstream = http.createServer((req, res) => {
      req.resume();
      if (req.url !== "/jwks") upstreamCalls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.url === "/jwks" ? { keys: [jwk] } : { name: "greeter", version: 3 }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const up = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const config = loadConfig({
      LANGFUSE_PUBLIC_KEY: "pk-lf-test",
      LANGFUSE_SECRET_KEY: "sk-lf-test",
      LANGFUSE_BASEURL: up,
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_SESSION_MODE: "stateful",
      MCP_OAUTH_ISSUER: ISSUER,
      MCP_OAUTH_AUDIENCE: AUD,
      MCP_OAUTH_JWKS_URI: `${up}/jwks`,
    });
    const registry = new LangfuseProjectRegistry(config);
    const tracer = new SelfTracer({
      enabled: false, baseUrl: up, publicKey: "", secretKey: "", serviceName: "t", serviceVersion: "0", transport: "http",
    });
    app = createHttpApp({
      config: { ...config, httpPort: 0 },
      registry,
      createMcpServer: (grantedAccess) =>
        createLangfuseMcpServer(registry, config, tracer, undefined, undefined, { grantedAccess }),
      serverName: "t",
      serverVersion: "0",
      log: () => {},
    });
    const { port } = await app.listen();
    url = new URL(`http://127.0.0.1:${port}/mcp`);
  });
  after(async () => {
    await app.drain(500);
    await new Promise((r) => upstream.close(r));
  });

  async function connect(scope: string, onElicit?: () => Record<string, string | boolean>) {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token(scope)}` } },
    });
    const client = new Client({ name: "t", version: "0" }, { capabilities: onElicit ? { elicitation: {} } : {} });
    if (onElicit) {
      client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: onElicit() }));
    }
    await client.connect(transport);
    return { client, sessionId: transport.sessionId ?? "" };
  }

  const post = (bearer: string, sessionId: string, body: unknown) =>
    fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify(body),
    });

  it("mcp:read sees only read tools; mcp:write sees writes", async () => {
    const read = await connect("mcp:read");
    const write = await connect("mcp:write");
    try {
      const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
      assert.equal((await names(read.client)).includes("create-prompt"), false);
      assert.equal((await names(write.client)).includes("create-prompt"), true);
      const forced = await read.client.callTool({ name: "create-score", arguments: { traceId: "t", name: "n", value: 1 } })
        .catch((e: unknown) => ({ isError: true, e }));
      assert.equal(forced.isError, true);
      assert.deepEqual(upstreamCalls, []);

      // Same subject, read token, write session: not usable.
      const res = await post(token("mcp:read"), write.sessionId, { jsonrpc: "2.0", id: 9, method: "tools/list" });
      assert.equal(res.status, 404);
      await res.body?.cancel();
    } finally {
      await read.client.close();
      await write.client.close();
    }
  });

  it("a valid token without an mcp scope gets 403 insufficient_scope; a bad token gets 401", async () => {
    const res = await post(token("openid"), "", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(res.status, 403);
    assert.match(res.headers.get("www-authenticate") ?? "", /insufficient_scope/);
    await res.body?.cancel();
    const [head, , signature] = token("mcp:write").split(".");
    const forged = `${head}.${token("mcp:read").split(".")[1]}.${signature}`;
    const bad = await post(forged, "", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(bad.status, 401);
    await bad.body?.cancel();
  });

  it("an in-chat approval prompt works over a stateful HTTP session", async () => {
    let asked = 0;
    const { client } = await connect("mcp:write", () => {
      asked += 1;
      return { approve: true, confirmName: "greeter" };
    });
    try {
      const res = await client.callTool({
        name: "promote-prompt-label",
        arguments: { name: "greeter", version: 3, newLabels: ["production"] },
      });
      assert.notEqual(res.isError, true, JSON.stringify(res.content));
      assert.equal(asked, 1);
      assert.deepEqual(upstreamCalls, ["PATCH /api/public/v2/prompts/greeter/versions/3"]);
    } finally {
      await client.close();
    }
  });
});
