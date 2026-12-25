import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ServerConfig } from "../src/config.js";
import {
  describeError,
  LangfuseHttpError,
  LangfuseProjectRegistry,
  type ProjectContext,
} from "../src/langfuse-client.js";
import { CircuitBreaker } from "../src/resilience.js";
import { describeErrorSync } from "../src/utils.js";
import {
  buildDailyMetricsQuery,
  buildHandoffTimeline,
  buildObservationsQuery,
  buildScoresV3Query,
  buildTraceFromObservations,
  dailyCostsFromMetricsV2,
  fetchExperiments,
  fetchObservationRows,
  fetchScores,
  fetchSession,
  fetchTrace,
  normalizeObservation,
  parseIo,
  summarizeSessions,
  summarizeTraces,
  traceFilters,
  type ObservationRow,
  datasetItemFromTrace,
} from "../src/v4-read.js";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

const RANGE = {
  fromTimestamp: "2026-12-03T00:00:00.000Z",
  toTimestamp: "2026-12-10T00:00:00.000Z",
};

/** Registry using the real fetchWithFallback logic without constructing SDK clients. */
function makeRegistry(apiVersion: ServerConfig["apiVersion"]): LangfuseProjectRegistry {
  const registry = Object.create(LangfuseProjectRegistry.prototype) as LangfuseProjectRegistry;
  (registry as unknown as { config: Partial<ServerConfig> }).config = { apiVersion };
  return registry;
}

function makeCtx(api: Record<string, (...args: unknown[]) => Promise<unknown>> = {}): ProjectContext {
  return {
    name: "default",
    profile: { publicKey: "pk-test", secretKey: "sk-test", baseUrl: "https://langfuse.test/" },
    api: api as unknown as ProjectContext["api"],
    prompts: {} as ProjectContext["prompts"],
    breaker: new CircuitBreaker(5, 1000),
  };
}

interface Recorded {
  url: URL;
  auth: string | null;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Stubs global fetch with a router: path -> (url) => [status, jsonBody]. */
function stubFetch(
  routes: Record<string, (url: URL) => [number, unknown]>,
  calls: Recorded[] = []
): Recorded[] {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("Authorization") });
    const handler = routes[url.pathname];
    if (!handler) {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }
    const [status, body] = handler(url);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
}

function v2Row(partial: Partial<ObservationRow>): ObservationRow {
  return {
    id: "o1",
    traceId: "t1",
    startTime: "2026-12-09T10:00:00.000Z",
    endTime: "2026-12-09T10:00:01.000Z",
    parentObservationId: null,
    type: "SPAN",
    name: "root",
    level: "DEFAULT",
    ...partial,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("v4 query builders", () => {
  it("builds a bounded v2 observations query with fields, root flag and filter", () => {
    const path = buildObservationsQuery({
      range: RANGE,
      fields: "core,basic,usage",
      limit: 50,
      cursor: "abc",
      isRootObservation: true,
      userId: "u1",
      filter: traceFilters({ traceName: "triage", sessionId: "s1", tags: ["prod"] }),
    });
    const url = new URL(path, "https://x");
    assert.equal(url.pathname, "/api/public/v2/observations");
    assert.equal(url.searchParams.get("fromStartTime"), RANGE.fromTimestamp);
    assert.equal(url.searchParams.get("toStartTime"), RANGE.toTimestamp);
    assert.equal(url.searchParams.get("fields"), "core,basic,usage");
    assert.equal(url.searchParams.get("limit"), "50");
    assert.equal(url.searchParams.get("cursor"), "abc");
    assert.equal(url.searchParams.get("isRootObservation"), "true");
    assert.equal(url.searchParams.get("userId"), "u1");
    assert.equal(url.searchParams.get("page"), null, "v2 uses cursors, not pages");
    const filter = JSON.parse(url.searchParams.get("filter") ?? "[]");
    assert.deepEqual(
      filter.map((f: { column: string }) => f.column),
      ["traceName", "sessionId", "tags"]
    );
    assert.equal(filter[2].type, "arrayOptions");
    assert.equal(filter[2].operator, "any of");
  });

  it("omits the filter param when there are no trace filters", () => {
    const url = new URL(buildObservationsQuery({ range: RANGE }), "https://x");
    assert.equal(url.searchParams.get("filter"), null);
  });

  it("builds a daily metrics v2 query with filters and a raised row_limit", () => {
    const q = JSON.parse(
      buildDailyMetricsQuery({ range: RANGE, traceName: "n", userId: "u", tags: ["a"] })
    );
    assert.equal(q.view, "observations");
    assert.deepEqual(q.timeDimension, { granularity: "day" });
    assert.deepEqual(q.dimensions, [{ field: "providedModelName" }]);
    assert.equal(q.config.row_limit, 1000);
    assert.deepEqual(
      q.filters.map((f: { column: string }) => f.column),
      ["traceName", "userId", "tags"]
    );
    const totals = JSON.parse(buildDailyMetricsQuery({ range: RANGE, byModel: false }));
    assert.deepEqual(totals.dimensions, []);
  });

  it("builds a v3 scores query, capping limit at 100 and joining trace IDs", () => {
    const url = new URL(
      buildScoresV3Query({
        range: RANGE,
        name: "accuracy",
        source: "EVAL",
        traceIds: ["t1", "t2"],
        limit: 500,
      }),
      "https://x"
    );
    assert.equal(url.pathname, "/api/public/v3/scores");
    assert.equal(url.searchParams.get("limit"), "100");
    assert.equal(url.searchParams.get("traceId"), "t1,t2");
    assert.equal(url.searchParams.get("source"), "EVAL");
    assert.equal(url.searchParams.get("fields"), "details,subject");
  });
});

describe("v4 row normalization", () => {
  it("parses JSON io strings and leaves plain text alone", () => {
    assert.deepEqual(parseIo('{"q":"hi"}'), { q: "hi" });
    assert.deepEqual(parseIo("[1,2]"), [1, 2]);
    assert.equal(parseIo("plain text"), "plain text");
    assert.equal(parseIo("{broken"), "{broken");
    assert.deepEqual(parseIo({ already: true }), { already: true });
  });

  it("maps v2 usage fields and v1 usage objects onto ObservationLike", () => {
    const v2 = normalizeObservation(
      v2Row({ inputUsage: 100, outputUsage: 20, totalUsage: 120, usageDetails: { reasoning: 7 } })
    );
    assert.deepEqual(v2.usage, { input: 100, output: 20, total: 120 });
    assert.deepEqual(v2.usageDetails, { reasoning: 7 });

    const v1 = normalizeObservation({
      ...v2Row({}),
      usage: { input: 5, output: 6, total: 11 },
    } as ObservationRow);
    assert.deepEqual(v1.usage, { input: 5, output: 6, total: 11 });

    assert.equal(normalizeObservation(v2Row({})).usage, null);
  });

  it("summarizes traces with cost (string or number), errors, latency and names", () => {
    const rows = [
      v2Row({ id: "a", traceId: "t1", traceName: "agent-run", totalCost: "0.5", isRootObservation: true }),
      v2Row({
        id: "b",
        traceId: "t1",
        parentObservationId: "a",
        level: "ERROR",
        totalCost: 0.25,
        startTime: "2026-12-09T10:00:00.500Z",
        endTime: "2026-12-09T10:00:03.000Z",
      }),
      v2Row({ id: "c", traceId: "t2", name: "older", startTime: "2026-12-08T00:00:00.000Z", endTime: null }),
    ];
    const [t1, t2] = summarizeTraces(rows);
    assert.equal(t1.id, "t1", "newest first");
    assert.equal(t1.name, "agent-run");
    assert.equal(t1.totalCost, 0.75);
    assert.equal(t1.errorCount, 1);
    assert.equal(t1.observationCount, 2);
    assert.equal(t1.latencySeconds, 3);
    assert.equal(t2.name, "older", "falls back to root observation name");
  });

  it("rebuilds a legacy-shaped trace with root input/output", () => {
    const trace = buildTraceFromObservations("t1", [
      v2Row({ id: "child", parentObservationId: "root", startTime: "2026-12-09T10:00:00.200Z" }),
      v2Row({ id: "root", input: '{"prompt":"x"}', output: "done", userId: "u1", sessionId: "s1" }),
    ]);
    assert.equal(trace.id, "t1");
    assert.deepEqual(trace.input, { prompt: "x" });
    assert.equal(trace.output, "done");
    assert.equal(trace.userId, "u1");
    assert.equal(trace.sessionId, "s1");
    assert.deepEqual(
      trace.observations.map((o) => o.id),
      ["root", "child"],
      "observations sorted chronologically"
    );
  });

  it("groups sessions and builds a chronological handoff timeline", () => {
    const rows = [
      v2Row({ id: "1", traceId: "t1", sessionId: "s1", userId: "u1", startTime: "2026-12-09T10:00:00.000Z" }),
      v2Row({ id: "2", traceId: "t2", sessionId: "s1", level: "ERROR", startTime: "2026-12-09T11:00:00.000Z" }),
      v2Row({ id: "3", traceId: "t3", sessionId: null }),
    ];
    const sessions = summarizeSessions(rows);
    assert.equal(sessions.length, 1, "rows without sessionId are skipped");
    assert.equal(sessions[0].traceCount, 2);
    assert.equal(sessions[0].errorCount, 1);
    assert.deepEqual(sessions[0].userIds, ["u1"]);

    const timeline = buildHandoffTimeline(rows.slice(0, 2));
    assert.deepEqual(
      timeline.map((s) => [s.step, s.traceId]),
      [
        [1, "t1"],
        [2, "t2"],
      ]
    );
  });

  it("sums v2 metrics rows into daily costs", () => {
    const days = dailyCostsFromMetricsV2([
      { time_dimension: "2026-12-02", sum_totalCost: 1 },
      { time_dimension: "2026-12-01T00:00:00Z", sum_totalCost: "0.5" },
      { time_dimension: "2026-12-02", sum_totalCost: 2 },
    ]);
    assert.deepEqual(days, [
      { date: "2026-12-01", cost: 0.5 },
      { date: "2026-12-02", cost: 3 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// fetchWithFallback version routing
// ---------------------------------------------------------------------------

describe("fetchWithFallback version routing", () => {
  it("auto: serves Langfuse v4 from the v2 endpoint without calling the fallback", async () => {
    const calls = stubFetch({ "/api/public/v2/observations": () => [200, { data: [{ id: "x" }] }] });
    let fallbackCalls = 0;
    const res = await makeRegistry("auto").fetchWithFallback(
      makeCtx(),
      "/api/public/v2/observations?fromStartTime=a",
      async () => {
        fallbackCalls++;
        return { data: [] };
      }
    );
    assert.equal(res.apiVersion, "v2");
    assert.deepEqual(res.data, { data: [{ id: "x" }] });
    assert.equal(fallbackCalls, 0);
    assert.equal(calls[0].url.origin + calls[0].url.pathname, "https://langfuse.test/api/public/v2/observations");
    assert.match(calls[0].auth ?? "", /^Basic /);
  });

  it("auto: falls back to the legacy SDK when the v4 endpoint 404s (Langfuse v3)", async () => {
    stubFetch({});
    const res = await makeRegistry("auto").fetchWithFallback(
      makeCtx(),
      "/api/public/v3/scores?x=1",
      async () => ({ legacy: true }),
      "v3"
    );
    assert.equal(res.apiVersion, "v1-fallback");
    assert.deepEqual(res.data, { legacy: true });
  });

  it("auto: labels non-v2 primaries (v3 scores, experiments)", async () => {
    stubFetch({ "/api/public/v3/scores": () => [200, { data: [] }] });
    const res = await makeRegistry("auto").fetchWithFallback(
      makeCtx(),
      "/api/public/v3/scores",
      async () => ({}),
      "v3"
    );
    assert.equal(res.apiVersion, "v3");
  });

  it("auto: surfaces non-404 HTTP errors instead of masking them with a v1 call", async () => {
    stubFetch({ "/api/public/v2/observations": () => [400, { message: "invalid filter" }] });
    let fallbackCalls = 0;
    await assert.rejects(
      makeRegistry("auto").fetchWithFallback(makeCtx(), "/api/public/v2/observations?filter=bad", async () => {
        fallbackCalls++;
        return {};
      }),
      (err: unknown) => {
        assert.ok(err instanceof LangfuseHttpError);
        assert.equal(err.status, 400);
        assert.match(err.message, /HTTP 400.*invalid filter/);
        assert.doesNotMatch(err.message, /filter=bad/, "query string is not echoed");
        return true;
      }
    );
    assert.equal(fallbackCalls, 0);
  });

  it("auto: reports both failures readably when the fallback also fails", async () => {
    stubFetch({});
    const legacy404 = new Response("Not Found", { status: 404, statusText: "Not Found" });
    await assert.rejects(
      makeRegistry("auto").fetchWithFallback(makeCtx(), "/api/public/v2/observations", () =>
        Promise.reject(legacy404)
      ),
      (err: unknown) => {
        const msg = (err as Error).message;
        assert.match(msg, /both API generations/);
        assert.match(msg, /v4 \/api\/public\/v2\/observations: .*HTTP 404/);
        assert.match(msg, /v1 fallback: HTTP 404 Not Found/);
        assert.doesNotMatch(msg, /\[object Response\]/);
        return true;
      }
    );
  });

  it("auto: falls back on network errors", async () => {
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const res = await makeRegistry("auto").fetchWithFallback(makeCtx(), "/api/public/v2/metrics", async () => "legacy");
    assert.equal(res.apiVersion, "v1-fallback");
  });

  it("v4: never falls back, even on 404", async () => {
    stubFetch({});
    let fallbackCalls = 0;
    await assert.rejects(
      makeRegistry("v4").fetchWithFallback(makeCtx(), "/api/public/v2/observations", async () => {
        fallbackCalls++;
        return {};
      }),
      /HTTP 404/
    );
    assert.equal(fallbackCalls, 0);
  });

  it("v1: calls only the legacy SDK path", async () => {
    const calls = stubFetch({ "/api/public/v2/observations": () => [200, {}] });
    const res = await makeRegistry("v1").fetchWithFallback(makeCtx(), "/api/public/v2/observations", async () => "legacy");
    assert.equal(res.apiVersion, "v1-fallback");
    assert.equal(calls.length, 0);
  });

  it("keeps fetchV2WithFallback as a v2-labelled alias", async () => {
    stubFetch({ "/api/public/v2/metrics": () => [200, { data: [] }] });
    const res = await makeRegistry("auto").fetchV2WithFallback(makeCtx(), "/api/public/v2/metrics", async () => ({}));
    assert.equal(res.apiVersion, "v2");
  });
});

// ---------------------------------------------------------------------------
// Paginated v4 readers
// ---------------------------------------------------------------------------

describe("v4 paginated readers", () => {
  it("follows the observations cursor until maxRows, then returns the next cursor", async () => {
    const calls = stubFetch({
      "/api/public/v2/observations": (url) =>
        url.searchParams.get("cursor") === "c2"
          ? [200, { data: [v2Row({ id: "3" }), v2Row({ id: "4" })], meta: { cursor: "c3" } }]
          : [200, { data: [v2Row({ id: "1" }), v2Row({ id: "2" })], meta: { cursor: "c2" } }],
    });
    const res = await fetchObservationRows(
      makeRegistry("auto"),
      makeCtx(),
      { range: RANGE, fields: "core,basic" },
      { maxRows: 3, pageSize: 2, fallback: async () => ({ data: [] }) }
    );
    assert.equal(res.apiVersion, "v2");
    // Rows the server returns beyond the requested remainder are kept (not
    // dropped) so the returned cursor stays consistent with what was read.
    assert.deepEqual(
      res.data.map((r) => r.id),
      ["1", "2", "3", "4"]
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url.searchParams.get("limit"), "1", "second page only asks for the remainder");
    assert.equal(res.cursor, "c3");
  });

  it("stops at the last page when no cursor is returned", async () => {
    stubFetch({ "/api/public/v2/observations": () => [200, { data: [v2Row({})], meta: {} }] });
    const res = await fetchObservationRows(
      makeRegistry("auto"),
      makeCtx(),
      { range: RANGE },
      { maxRows: 100, fallback: async () => ({ data: [] }) }
    );
    assert.equal(res.data.length, 1);
    assert.equal(res.cursor, undefined);
  });

  it("returns legacy rows unchanged when the first page falls back (Langfuse v3)", async () => {
    stubFetch({});
    const res = await fetchObservationRows(
      makeRegistry("auto"),
      makeCtx(),
      { range: RANGE },
      { maxRows: 10, fallback: async () => ({ data: [v2Row({ id: "legacy" })], meta: { page: 1 } }) }
    );
    assert.equal(res.apiVersion, "v1-fallback");
    assert.equal(res.data[0].id, "legacy");
    assert.deepEqual(res.meta, { page: 1 });
  });

  it("fetchTrace rebuilds a trace from v2 observations filtered by traceId", async () => {
    const calls = stubFetch({
      "/api/public/v2/observations": () => [
        200,
        {
          data: [
            v2Row({ id: "r", traceId: "t9", input: '{"a":1}', output: "ok", traceName: "triage", totalCost: 0.1 }),
            v2Row({ id: "c", traceId: "t9", parentObservationId: "r", level: "ERROR", totalCost: 0.2 }),
          ],
        },
      ],
    });
    const { apiVersion, trace } = await fetchTrace(makeRegistry("auto"), makeCtx(), "t9", RANGE);
    assert.equal(apiVersion, "v2");
    assert.equal(calls[0].url.searchParams.get("traceId"), "t9");
    assert.match(calls[0].url.searchParams.get("fields") ?? "", /\bio\b/);
    assert.equal(trace.name, "triage");
    assert.deepEqual(trace.input, { a: 1 });
    assert.equal(trace.totalCost, 0.3);
    assert.equal(trace.errorCount, 1);
  });

  it("fetchTrace explains an empty window instead of returning an empty trace", async () => {
    stubFetch({ "/api/public/v2/observations": () => [200, { data: [] }] });
    await assert.rejects(
      fetchTrace(makeRegistry("auto"), makeCtx(), "missing", RANGE),
      /no observations between .* Widen the time window/
    );
  });

  it("fetchTrace falls back to the SDK traceGet on Langfuse v3", async () => {
    stubFetch({});
    const ctx = makeCtx({ traceGet: async (id) => ({ id, name: "legacy-trace" }) });
    const { apiVersion, trace } = await fetchTrace(makeRegistry("auto"), ctx, "t1", RANGE);
    assert.equal(apiVersion, "v1-fallback");
    assert.deepEqual(trace, { id: "t1", name: "legacy-trace" });
  });

  it("fetchSession filters v2 observations by sessionId", async () => {
    const calls = stubFetch({
      "/api/public/v2/observations": () => [200, { data: [v2Row({ sessionId: "s1" })] }],
    });
    const res = await fetchSession(makeRegistry("auto"), makeCtx(), "s1", RANGE);
    assert.equal(res.apiVersion, "v2");
    const filter = JSON.parse(calls[0].url.searchParams.get("filter") ?? "[]");
    assert.deepEqual(filter, [{ type: "string", column: "sessionId", operator: "=", value: "s1" }]);
    assert.ok("rows" in res && res.rows.length === 1);
  });

  it("fetchScores reads Scores API v3 with cursor pagination", async () => {
    stubFetch({
      "/api/public/v3/scores": (url) =>
        url.searchParams.get("cursor")
          ? [200, { data: [{ id: "s2", value: 0.4 }], meta: {} }]
          : [200, { data: [{ id: "s1", value: 0.9 }], meta: { cursor: "n" } }],
    });
    const res = await fetchScores(
      makeRegistry("auto"),
      makeCtx(),
      { range: RANGE, source: "EVAL" },
      { maxRows: 10, fallback: async () => ({ data: [] }) }
    );
    assert.equal(res.apiVersion, "v3");
    assert.deepEqual(
      res.data.map((s) => s.id),
      ["s1", "s2"]
    );
  });

  it("fetchExperiments resolves the dataset id then lists experiments", async () => {
    const calls = stubFetch({
      "/api/public/v2/datasets/demo%2Ftask": () => [200, { id: "ds_1", name: "demo/task" }],
      "/api/public/experiments": () => [200, { data: [{ id: "exp_1", name: "run-a" }], meta: {} }],
    });
    const res = await fetchExperiments(makeRegistry("auto"), makeCtx(), "demo/task", {
      fromStartTime: RANGE.fromTimestamp,
      limit: 20,
      fallback: async () => ({ legacy: true }),
    });
    assert.equal(res.apiVersion, "experiments");
    assert.equal(res.datasetId, "ds_1");
    const expCall = calls.find((c) => c.url.pathname === "/api/public/experiments");
    assert.equal(expCall?.url.searchParams.get("datasetId"), "ds_1");
    assert.equal(expCall?.url.searchParams.get("fromStartTime"), RANGE.fromTimestamp);
  });

  it("fetchExperiments falls back to legacy dataset runs on Langfuse v3", async () => {
    stubFetch({});
    const res = await fetchExperiments(makeRegistry("auto"), makeCtx(), "ds", {
      fromStartTime: RANGE.fromTimestamp,
      limit: 20,
      fallback: async () => ({ data: ["legacy-run"] }),
    });
    assert.equal(res.apiVersion, "v1-fallback");
    assert.deepEqual(res.data, { data: ["legacy-run"] });
  });
});

// ---------------------------------------------------------------------------
// Error rendering
// ---------------------------------------------------------------------------

describe("error rendering for SDK-thrown Responses", () => {
  it("describeErrorSync renders a Response instead of [object Response]", () => {
    const res = new Response("gone", { status: 404, statusText: "Not Found" });
    const msg = describeErrorSync(res);
    assert.match(msg, /^HTTP 404 Not Found/);
    assert.match(msg, /legacy v1 read APIs are removed/);
    assert.equal(describeErrorSync(new Error("boom")), "boom");
    assert.equal(describeErrorSync("plain"), "plain");
  });

  it("describeError reads the Response body asynchronously", async () => {
    const msg = await describeError(new Response("{\"message\":\"nope\"}", { status: 401 }));
    assert.match(msg, /^HTTP 401.*nope/);
  });
});

describe("datasetItemFromTrace", () => {
  it("uses the root input when present", () => {
    const r = datasetItemFromTrace({ input: { q: 1 }, output: "a", observations: [] });
    assert.equal(r.inputSource, "root");
    assert.deepEqual(r.input, { q: 1 });
    assert.equal(r.expectedOutput, "a");
  });

  it("falls back to the first GENERATION input when the root span has none", () => {
    const r = datasetItemFromTrace({
      input: null,
      observations: [
        { type: "SPAN", name: "RunWorkflow:X", input: null },
        { type: "SPAN", name: "tool", input: "tool-in" },
        { type: "GENERATION", name: "litellm_request", input: [{ role: "user", content: "hi" }], output: "ok" },
      ],
    });
    assert.equal(r.inputSource, "observation");
    assert.deepEqual(r.input, [{ role: "user", content: "hi" }]);
    assert.equal(r.expectedOutput, "ok");
  });

  it("builds a structured failure case when no observation has input", () => {
    const r = datasetItemFromTrace({
      name: "RunWorkflow:DemoLeaderTaskV2",
      input: null,
      observations: [
        { type: "SPAN", name: "RunWorkflow:DemoLeaderTaskV2", input: null },
        { type: "GENERATION", name: "litellm_request", level: "ERROR", statusMessage: "all models failed" },
      ],
    });
    assert.equal(r.inputSource, "structured-case");
    const input = r.input as { errorCount: number; steps: string[]; errors: { statusMessage: string }[] };
    assert.equal(input.errorCount, 1);
    assert.deepEqual(input.steps, ["RunWorkflow:DemoLeaderTaskV2", "litellm_request"]);
    assert.equal(input.errors[0].statusMessage, "all models failed");
    assert.notEqual(r.input, undefined);
  });
});

describe("bounded pagination guardrails", () => {
  it("stops when the upstream repeats the same cursor (no infinite loop)", async () => {
    const calls = stubFetch({
      "/api/public/v2/observations": () => [200, { data: [v2Row({ id: "x" })], meta: { cursor: "same" } }],
    });
    const res = await fetchObservationRows(
      makeRegistry("auto"),
      makeCtx(),
      { range: RANGE, fields: "core,basic" },
      { maxRows: 1000, pageSize: 1, cursor: "same", fallback: async () => ({ data: [] }) }
    );
    assert.equal(calls.length, 1);
    assert.equal(res.data.length, 1);
  });

  it("stops on an empty page that still carries a cursor", async () => {
    let n = 0;
    const calls = stubFetch({
      "/api/public/v2/observations": () => [200, { data: [], meta: { cursor: `c${++n}` } }],
    });
    await fetchObservationRows(
      makeRegistry("auto"),
      makeCtx(),
      { range: RANGE, fields: "core,basic" },
      { maxRows: 1000, fallback: async () => ({ data: [] }) }
    );
    assert.equal(calls.length, 1);
  });

  it("honours the registry maxPages / maxRows caps", async () => {
    let n = 0;
    const calls = stubFetch({
      "/api/public/v2/observations": () => [200, { data: [v2Row({ id: String(++n) })], meta: { cursor: `c${n}` } }],
    });
    const registry = makeRegistry("auto");
    Object.assign(registry, { maxPages: 3, maxRows: 2 });
    const res = await fetchObservationRows(
      registry,
      makeCtx(),
      { range: RANGE, fields: "core,basic" },
      { maxRows: 1000, pageSize: 1, fallback: async () => ({ data: [] }) }
    );
    assert.equal(calls.length, 2, "maxRows=2 with 1 row per page");
    assert.equal(res.data.length, 2);

    n = 0;
    const calls2: unknown[] = [];
    stubFetch(
      { "/api/public/v2/observations": () => [200, { data: [v2Row({ id: String(++n) })], meta: { cursor: `d${n}` } }] },
      calls2 as never
    );
    Object.assign(registry, { maxPages: 3, maxRows: 100 });
    const res2 = await fetchObservationRows(
      registry,
      makeCtx(),
      { range: RANGE, fields: "core,basic" },
      { maxRows: 100, pageSize: 1, fallback: async () => ({ data: [] }) }
    );
    assert.equal(calls2.length, 3, "maxPages=3");
    assert.equal(res2.cursor, "d3");
  });
});
