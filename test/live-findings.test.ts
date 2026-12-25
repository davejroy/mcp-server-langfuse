/** Regressions for defects found by running every tool against real Langfuse servers (scripts/live-check.mjs). */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { analyzeReasoningEfficiency, GovernanceAuditLogger, HitlApprovalManager } from "../src/governance.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
import { configureOutbound } from "../src/net.js";
import { serializeSafePayload, truncateLongStrings } from "../src/security.js";
import { createLangfuseMcpServer } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";
import { scoreProblem } from "../src/tools/evaluation.js";
import { compactRow, scoredTraceId } from "../src/v4-read.js";

interface Sent {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}
type Reply = [status: number, body: unknown];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  configureOutbound(null);
});

/** Calls one tool on a server whose Langfuse is `reply`. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  reply: (req: Sent) => Reply | undefined,
  env: Record<string, string> = {}
) {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const req: Sent = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(req);
    const [status, body] = reply(req) ?? [404, { message: "Not Found" }];
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const config = loadConfig({
    LANGFUSE_PUBLIC_KEY: "pk-lf-test",
    LANGFUSE_SECRET_KEY: "sk-lf-test",
    LANGFUSE_BASEURL: "https://langfuse.test",
    ...env,
  });
  const tracer = new SelfTracer({
    enabled: false,
    baseUrl: config.langfuseBaseUrl,
    publicKey: config.langfusePublicKey,
    secretKey: config.langfuseSecretKey,
    serviceName: "test",
    serviceVersion: "0.0.0",
    transport: "stdio",
  });
  const server = createLangfuseMcpServer(
    new LangfuseProjectRegistry(config),
    config,
    tracer,
    new GovernanceAuditLogger(config.auditLogPath),
    new HitlApprovalManager(config.approvalSecret)
  );
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    return { sent, isError: result.isError === true, text, out: result.structuredContent as Record<string, any> };
  } finally {
    await client.close();
    await server.close();
  }
}

describe("values used twice in a result", () => {
  it("are copied both times instead of emptied", () => {
    const tags = ["a", "b"];
    assert.deepEqual(truncateLongStrings({ tags, rows: [{ tags }] }, 100), { tags: ["a", "b"], rows: [{ tags: ["a", "b"] }] });
  });

  it("a real cycle still ends", () => {
    const loop: Record<string, unknown> = { n: 1 };
    loop.self = loop;
    assert.match(serializeSafePayload(loop, { redact: false, maxChars: 1000 }), /\[Circular\]/);
  });
});

describe("list-traces and list-sessions totals", () => {
  const root = {
    id: "o1", traceId: "t1", sessionId: "s1", name: "root", startTime: "2026-12-24T00:00:00Z",
    parentObservationId: null, isRootObservation: true, level: "DEFAULT", totalCost: null,
  };
  const metrics = (field: string, id: string) => ({
    data: [
      { [field]: id, level: "DEFAULT", count_count: 10, sum_totalCost: 0.5 },
      { [field]: id, level: "ERROR", count_count: 1, sum_totalCost: 0.25 },
    ],
  });

  for (const [tool, field, id] of [["list-traces", "traceId", "t1"], ["list-sessions", "sessionId", "s1"]] as const) {
    it(`${tool} counts every observation, not only the root`, async () => {
      const { sent, out } = await callTool(tool, {}, (r) => {
        if (r.path === "/api/public/v2/observations") return [200, { data: [root], meta: {} }];
        if (r.path === "/api/public/v2/metrics") return [200, metrics(field, id)];
      });
      assert.equal(out.data[0].observationCount, 11);
      assert.equal(out.data[0].errorCount, 1);
      assert.equal(out.data[0].totalCost, 0.75);
      const query = JSON.parse(sent.find((s) => s.path.endsWith("/metrics"))?.query.get("query") ?? "{}");
      assert.equal(query.orderBy[0].direction, "desc", "Langfuse refuses the query without it");
      assert.ok(query.config.row_limit > 0);
    });

    it(`${tool} says so when the totals are unknown`, async () => {
      const { out } = await callTool(tool, {}, (r) => {
        if (r.path === "/api/public/v2/observations") return [200, { data: [root], meta: {} }];
        if (r.path === "/api/public/v2/metrics") return [400, { message: "bad query" }];
      });
      assert.equal(out.data[0].totalCost, null);
      assert.equal(out.data[0].observationCount, null);
      assert.match(out.warning, /unavailable/);
    });
  }
});

describe("reasoning tokens", () => {
  const gen = (usageDetails: Record<string, number>) => [{ type: "GENERATION", usageDetails }];
  for (const key of ["output_reasoning_tokens", "reasoning_tokens", "reasoning", "output_reasoning", "thinking", "thoughts_token_count"]) {
    it(`counts ${key}`, () => {
      assert.equal(analyzeReasoningEfficiency(gen({ output: 100, [key]: 300 })).totalReasoningTokens, 300);
    });
  }
  it("does not add up two names for the same count, or unrelated keys", () => {
    const res = analyzeReasoningEfficiency(gen({ output: 100, reasoning: 300, output_reasoning_tokens: 300, input_cached_tokens: 900 }));
    assert.equal(res.totalReasoningTokens, 300);
  });
});

describe("create-score", () => {
  const numeric = { dataType: "NUMERIC", minValue: 0, maxValue: 1 };

  it("knows the values Langfuse would drop", () => {
    assert.match(scoreProblem({ value: 7 }, numeric) ?? "", /maximum of 1/);
    assert.match(scoreProblem({ value: -1 }, numeric) ?? "", /minimum of 0/);
    assert.match(scoreProblem({ value: "x" }, numeric) ?? "", /must be a number/);
    assert.match(scoreProblem({ value: 1, dataType: "BOOLEAN" }, numeric) ?? "", /score config is NUMERIC/);
    assert.match(scoreProblem({ value: 1 }, { ...numeric, isArchived: true }) ?? "", /archived/);
    assert.match(scoreProblem({ value: "yes", dataType: "BOOLEAN" }) ?? "", /0 or 1/);
    assert.match(scoreProblem({ value: "c" }, { dataType: "CATEGORICAL", categories: [{ label: "a" }] }) ?? "", /categories: a/);
    assert.equal(scoreProblem({ value: 0.5 }, numeric), undefined);
    assert.equal(scoreProblem({ value: "a" }, { dataType: "CATEGORICAL", categories: [{ label: "a" }] }), undefined);
    assert.equal(scoreProblem({ value: "free text" }), undefined);
  });

  const reply = (r: Sent): Reply | undefined => {
    if (r.path === "/api/public/score-configs/c1") return [200, { id: "c1", name: "q", ...numeric }];
    if (r.path === "/api/public/scores") return [202, { message: "Accepted" }];
  };

  it("refuses an out-of-range value before writing", async () => {
    const { sent, isError, text } = await callTool("create-score", { traceId: "t", name: "q", value: 7, configId: "c1" }, reply);
    assert.equal(isError, true);
    assert.match(text, /maximum of 1/);
    assert.ok(!sent.some((s) => s.method === "POST"));
  });

  it("returns the id it sent", async () => {
    const { sent, out } = await callTool("create-score", { traceId: "t", name: "q", value: 1, configId: "c1" }, reply);
    const body = sent.find((s) => s.method === "POST")?.body;
    assert.ok(out.id);
    assert.equal((Array.isArray(body) ? body[0] : body).id, out.id);
  });
});

describe("get-skill", () => {
  it("reads a prompt whose name the Skills API does not accept", async () => {
    const { sent, isError, text } = await callTool("get-skill", { name: "team/greeting" }, (r) => {
      if (r.path.startsWith("/api/public/skills")) return [400, { message: "Invalid request data" }];
      if (r.path.startsWith("/api/public/v2/prompts/")) {
        return [200, { name: "team/greeting", version: 1, type: "text", prompt: "Hello", config: {}, labels: ["production"], tags: ["skill"] }];
      }
    });
    assert.equal(isError, false, text);
    assert.match(text, /Hello/);
    assert.ok(!sent.some((s) => s.path.startsWith("/api/public/skills")));
  });
});

describe("forecast-spend-burn-rate", () => {
  it("averages over the window, not over the calendar days it touches", async () => {
    const data = Array.from({ length: 8 }, (_, i) => ({ time_dimension: `2026-12-${17 + i}`, sum_totalCost: i === 0 ? 0 : 1 }));
    const { out } = await callTool("forecast-spend-burn-rate", { lookbackDays: 7 }, (r) =>
      r.path === "/api/public/v2/metrics" ? [200, { data }] : undefined
    );
    assert.equal(out.avgDailySpendUsd, 1);
  });
});

describe("v4 rows", () => {
  it("a score on a trace, or on one of its observations, counts for the trace", () => {
    assert.equal(scoredTraceId({ subject: { kind: "trace", id: "t1" } }), "t1");
    assert.equal(scoredTraceId({ subject: { kind: "observation", id: "o1", traceId: "t1" } }), "t1");
    assert.equal(scoredTraceId({ subject: { kind: "session", id: "s1" } }), undefined);
    assert.equal(scoredTraceId({ traceId: "t1" }), "t1");
  });

  it("empty columns are dropped, zero and false are kept", () => {
    assert.deepEqual(compactRow({ id: "o", name: "", userId: null, metadata: {}, tags: [], inputUsage: 0, isRootObservation: false }), {
      id: "o", inputUsage: 0, isRootObservation: false,
    });
  });
});

describe("get-usage-breakdown", () => {
  const rows = [
    { tags: ["client:codex", "team:a"], count_count: 2, sum_totalCost: 0.5, sum_inputTokens: 100, sum_outputTokens: 20, sum_totalTokens: 120 },
    { tags: ["client:codex"], count_count: 1, sum_totalCost: 0.25, sum_inputTokens: 10, sum_outputTokens: 5, sum_totalTokens: 15 },
    { tags: [], count_count: 4, sum_totalCost: 0, sum_inputTokens: 1, sum_outputTokens: 1, sum_totalTokens: 2 },
  ];

  it("counts an observation under each of its tags and honours tagPrefix", async () => {
    const { out, sent } = await callTool("get-usage-breakdown", { groupBy: "tag", tagPrefix: "client:" }, (r) =>
      r.path === "/api/public/v2/metrics" ? [200, { data: rows }] : undefined
    );
    assert.deepEqual(out.rows, [
      { key: "client:codex", observations: 3, inputTokens: 110, outputTokens: 25, totalTokens: 135, costUsd: 0.75 },
    ]);
    assert.equal(out.totals, null);
    const query = JSON.parse(sent[0]!.query.get("query")!);
    assert.deepEqual(query.dimensions, [{ field: "tags" }]);
    assert.deepEqual(query.orderBy, [{ field: "sum_totalCost", direction: "desc" }]);
  });

  it("on Langfuse v3 groups by model from daily metrics and refuses other dimensions", async () => {
    const v3 = (r: Sent): Reply | undefined =>
      r.path === "/api/public/metrics/daily"
        ? [200, { data: [{ usage: [{ model: "m1", inputUsage: 5, outputUsage: 1, totalUsage: 6, totalCost: 0.1, countObservations: 2 }] }] }]
        : undefined;
    const byModel = await callTool("get-usage-breakdown", {}, v3);
    assert.equal(byModel.out.apiVersion, "v1-fallback");
    assert.deepEqual(byModel.out.rows[0], { key: "m1", observations: 2, inputTokens: 5, outputTokens: 1, totalTokens: 6, costUsd: 0.1 });
    const byTag = await callTool("get-usage-breakdown", { groupBy: "tag" }, v3);
    assert.match(byTag.text, /v4 Metrics API/);
  });
});

describe("audit-model-prices", () => {
  it("separates models with no price definition from priced models that cost nothing", async () => {
    const { out } = await callTool("audit-model-prices", {}, (r) => {
      if (r.path === "/api/public/v2/metrics") {
        return [200, { data: [
          { providedModelName: "gpt-4o-mini", count_count: 3, sum_totalCost: 0.4, sum_totalTokens: 900 },
          { providedModelName: "my-local-model", count_count: 2, sum_totalCost: 0, sum_totalTokens: 50 },
          { providedModelName: "GPT-4O", count_count: 1, sum_totalCost: 0, sum_totalTokens: 10 },
          { providedModelName: null, count_count: 9, sum_totalCost: 0, sum_totalTokens: 0 },
        ] }];
      }
      if (r.path === "/api/public/models") {
        return [200, { data: [
          { modelName: "gpt-4o-mini", matchPattern: "(?i)^(gpt-4o-mini)$", isLangfuseManaged: true },
          { modelName: "gpt-4o", matchPattern: "(?i)^(gpt-4o)$", isLangfuseManaged: true },
          { modelName: "broken", matchPattern: "(?i)^(unclosed", isLangfuseManaged: false },
        ], meta: { totalPages: 1 } }];
      }
    });
    assert.equal(out.unpricedModels, 2);
    assert.equal(out.unpricedTokens, 60);
    assert.deepEqual(
      out.models.map((m: { model: string; status: string }) => [m.model, m.status]),
      [["my-local-model", "no-price-definition"], ["GPT-4O", "priced-but-zero-cost"], ["gpt-4o-mini", "ok"]]
    );
  });
});

describe("run-dataset-experiment", () => {
  it("sends a list input as JSON", async () => {
    const { sent } = await callTool(
      "run-dataset-experiment",
      { datasetName: "d", promptName: "p", model: "m", runName: "r" },
      (r) => {
        if (r.path.endsWith("/chat/completions")) return [200, { choices: [{ message: { content: "ok" } }] }];
        if (r.path === "/api/public/dataset-items") return [200, { data: [{ id: "i1", input: [{ role: "user" }] }], meta: {} }];
        if (r.path.startsWith("/api/public/v2/prompts/")) {
          return [200, { name: "p", version: 1, type: "text", prompt: "Q {{input}}", config: {}, labels: [], tags: [] }];
        }
      },
      { LANGFUSE_AI_GATEWAY_PUBLIC_URL: "https://gateway.test", LANGFUSE_GATEWAY_KEY: "gw-test" }
    );
    const asked = sent.find((s) => s.path.endsWith("/chat/completions"))?.body.messages[0].content;
    assert.equal(asked, 'Q [{"role":"user"}]');
  });
});

describe("Langfuse v3 servers", () => {
  it("links the dataset run, because v3 accepts the spans but ignores the experiment", async () => {
    const { sent, out, text } = await callTool(
      "run-dataset-experiment",
      { datasetName: "d", promptName: "p", model: "m", runName: "r" },
      (r) => {
        if (r.path.endsWith("/chat/completions")) return [200, { choices: [{ message: { content: "ok" } }] }];
        if (r.path === "/api/public/dataset-items") return [200, { data: [{ id: "i1", input: "q" }], meta: {} }];
        if (r.path.startsWith("/api/public/v2/prompts/")) {
          return [200, { name: "p", version: 1, type: "text", prompt: "Q {{input}}", config: {}, labels: [], tags: [] }];
        }
        if (r.path.startsWith("/api/public/v2/datasets/")) return [200, { id: "ds", name: "d" }];
        if (r.path === "/api/public/otel/v1/traces" || r.path === "/api/public/dataset-run-items") return [200, {}];
      },
      { LANGFUSE_AI_GATEWAY_PUBLIC_URL: "https://gateway.test", LANGFUSE_GATEWAY_KEY: "gw-test" }
    );
    assert.equal(out?.ingestion.mode, "otel-dataset-run-items", text);
    const link = sent.find((s) => s.path === "/api/public/dataset-run-items");
    assert.equal(link?.body.runName, "r");
    assert.equal(link?.body.traceId, out.results[0].traceId);
  });

  it("scans child observations for policy violations", async () => {
    const { out } = await callTool("scan-traces-for-policy-violations", {}, (r) => {
      if (r.path === "/api/public/traces") return [200, { data: [{ id: "t1", name: "n", input: "hi", output: "ok" }], meta: {} }];
      if (r.path === "/api/public/observations") {
        return [200, { data: [{ id: "o1", traceId: "t1", input: "SSN 123-45-6789" }, { id: "o2", traceId: "other", input: "SSN 123-45-6789" }], meta: {} }];
      }
    });
    assert.equal(out.violationsFound, 1);
    assert.deepEqual(out.findings[0].traceId, "t1");
  });

  it("gives handoffs their cost and latency", async () => {
    const { out, text } = await callTool("trace-agent-handoffs", { sessionId: "s1" }, (r) => {
      if (r.path === "/api/public/sessions/s1") return [200, { id: "s1", traces: [{ id: "t1", name: "n", timestamp: "2026-12-24T00:00:00Z" }] }];
      if (r.path === "/api/public/traces") return [200, { data: [{ id: "t1", totalCost: 0.5, latency: 2 }], meta: {} }];
    });
    assert.equal(out?.handoffs[0].totalCost, 0.5, text);
    assert.equal(out.handoffs[0].latencySeconds, 2);
  });
});
