import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import test from "node:test";

test("Streamable HTTP server boots, enforces auth, and validates Zod tool schemas", async () => {
  const port = 3091;
  const token = "ci-smoke-token-123456";
  const child = spawn(process.execPath, ["./build/src/index.js"], {
    env: {
      ...process.env,
      LANGFUSE_PUBLIC_KEY: "pk-lf-test",
      LANGFUSE_SECRET_KEY: "sk-lf-test",
      LANGFUSE_BASEURL: "https://example.invalid",
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "127.0.0.1",
      MCP_HTTP_PORT: String(port),
      MCP_AUTH_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    // Wait for /health
    let healthy = false;
    for (let i = 0; i < 20; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // still starting
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, "MCP HTTP server failed to become healthy");

    // 1. Unauthenticated request must return 401
    const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauth.status, 401);

    // 1b. DNS-rebinding guard: a foreign Host header must be rejected even with a valid token
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: "attacker.example",
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }));
    });
    assert.equal(badHostStatus, 403, "foreign Host header should be rejected");

    // 2. tools/list must succeed with valid Zod schemas (catches Zod v3/v4 mismatch)
    const listRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.text();
    assert.match(listBody, /"get-prompts"/);
    assert.doesNotMatch(listBody, /expected a Zod schema/i);

    // 3. tools/call list-projects must succeed end-to-end
    const callRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list-projects", arguments: {} },
      }),
    });
    assert.equal(callRes.status, 200);
    const callBody = await callRes.text();
    assert.match(callBody, /profiles/);
    assert.match(callBody, /circuitState/);
  } finally {
    child.kill("SIGKILL");
  }
});
