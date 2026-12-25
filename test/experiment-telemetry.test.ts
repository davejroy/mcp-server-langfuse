import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { GovernanceAuditLogger, HitlApprovalManager } from "../src/governance.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
import { configureOutbound } from "../src/net.js";
import { createLangfuseMcpServer } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";
import { errorResult, okResult } from "../src/utils.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  configureOutbound(null);
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function tracer(enabled: boolean): SelfTracer {
  return new SelfTracer({
    enabled,
    baseUrl: "https://langfuse.test",
    publicKey: "pk-lf-test",
    secretKey: "sk-lf-test",
    serviceName: "test",
    serviceVersion: "0.0.0",
    transport: "stdio",
  });
}

describe("self-tracing", () => {
  it("exports a returned tool error as a failed span", async () => {
    const statuses: Array<{ code: number; message: string }> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      statuses.push(JSON.parse(String(init?.body)).resourceSpans[0].scopeSpans[0].spans[0].status);
      return json({});
    }) as typeof fetch;
    const t = tracer(true);
    await t.traceTool("get-trace", "default", async () => errorResult("Failed to fetch trace", new Error("HTTP 503")));
    await t.traceTool("get-trace", "default", async () => okResult({ id: "t1" }));
    await new Promise((resolve) => setTimeout(resolve, 50)); // export is fire-and-forget
    assert.equal(statuses.length, 2);
    assert.equal(statuses[0].code, 2);
    assert.match(statuses[0].message, /HTTP 503/);
    assert.deepEqual(statuses[1], { code: 1, message: "" });
  });
});

describe("run-dataset-experiment", () => {
  interface Sent { path: string; body: Record<string, any> }

  /** "bad" gets a 500 from the gateway, "down" a network error, anything else succeeds. */
  async function run(inputs: string[], apiVersion: string) {
    const sent: Sent[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      sent.push({ path: url.pathname, body });
      if (url.hostname === "gateway.test") {
        const text = body.messages[0].content as string;
        if (text.includes("down")) throw new TypeError("fetch failed");
        if (text.includes("bad")) return json({ error: "model overloaded" }, 500);
        return json({ choices: [{ message: { content: "fine" } }] });
      }
      if (url.pathname === "/api/public/dataset-items") {
        return json({ data: inputs.map((i) => ({ id: `item-${i}`, input: i })), meta: {} });
      }
      if (url.pathname.startsWith("/api/public/v2/prompts/")) {
        return json({ name: "p", version: 1, type: "text", prompt: "Q {{input}}", config: {}, labels: [], tags: [] });
      }
      if (url.pathname.startsWith("/api/public/v2/datasets/")) return json({ id: "ds-1", name: "d" });
      return json({ successes: [], errors: [] });
    }) as typeof fetch;

    const config = loadConfig({
      LANGFUSE_PUBLIC_KEY: "pk-lf-test",
      LANGFUSE_SECRET_KEY: "sk-lf-test",
      LANGFUSE_BASEURL: "https://langfuse.test",
      LANGFUSE_API_VERSION: apiVersion,
      LANGFUSE_AI_GATEWAY_PUBLIC_URL: "https://gateway.test",
      LANGFUSE_GATEWAY_KEY: "gw-test",
    });
    const server = createLangfuseMcpServer(
      new LangfuseProjectRegistry(config),
      config,
      tracer(false),
      new GovernanceAuditLogger(config.auditLogPath),
      new HitlApprovalManager(config.approvalSecret)
    );
    const client = new Client({ name: "test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const result = await client.callTool({
        name: "run-dataset-experiment",
        arguments: { datasetName: "d", promptName: "p", model: "m", runName: "r" },
      });
      return { sent, result, out: result.structuredContent as Record<string, any> };
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("records failed items in the OTel experiment, with an error status", async () => {
    const { sent, result, out } = await run(["good", "bad", "down"], "v4");
    assert.ok(!result.isError, JSON.stringify(result.content));
    const otlp = sent.find((c) => c.path === "/api/public/otel/v1/traces");
    assert.ok(otlp, "nothing was ingested");
    const spans = otlp.body.resourceSpans[0].scopeSpans[0].spans as Array<Record<string, any>>;
    const roots = spans.filter((s) => s.name === "experiment-item");
    assert.deepEqual(roots.map((s) => s.status.code), [1, 2, 2]);
    assert.match(roots[1].status.message, /HTTP 500/);
    assert.equal(out.failedItems, 2);
    for (const r of out.results) assert.ok(r.traceId, `${r.datasetItemId} has no trace`);
  });

  it("records a run in which every item failed", async () => {
    const { sent, out } = await run(["bad"], "v4");
    assert.ok(sent.some((c) => c.path === "/api/public/otel/v1/traces"));
    assert.equal(out.ingestion.mode, "otel-experiment");
  });

  it("links failed items on Langfuse v3 too", async () => {
    const { sent, out } = await run(["good", "bad"], "v1");
    assert.equal(out.ingestion.mode, "v1-dataset-run-items");
    assert.equal(sent.filter((c) => c.path === "/api/public/dataset-run-items").length, 2);
    const traces = sent.filter((c) => c.path === "/api/public/ingestion").map((c) => c.body.batch[0].body);
    assert.equal(traces[0].metadata.error, undefined);
    assert.match(traces[1].metadata.error, /HTTP 500/);
  });
});
