#!/usr/bin/env node
/**
 * Runs every tool of the built server against a real Langfuse.
 *
 *   node scripts/live-check.mjs              read tools only, changes nothing
 *   node scripts/live-check.mjs --seed       ALSO writes test data and runs the
 *                                            write tools. Throwaway project only.
 *
 * Needs LANGFUSE_BASEURL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY. Output is
 * tool names, timings, sizes and counts. Trace content is printed only with
 * --dump, so the default output of a read-only run is safe to share.
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const SEED = process.argv.includes("--seed");
const DUMP = process.argv.includes("--dump");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base = (process.env.LANGFUSE_BASEURL ?? process.env.LANGFUSE_HOST ?? "").replace(/\/+$/, "");
const { LANGFUSE_PUBLIC_KEY: pub, LANGFUSE_SECRET_KEY: sec } = process.env;
if (!base || !pub || !sec) {
  console.error("Set LANGFUSE_BASEURL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY.");
  process.exit(2);
}

const failures = [];
const slow = [];
const covered = new Set();
const hex = (n) => randomBytes(n).toString("hex");
const run = `lc-${hex(3)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(name, ok, detail = "") {
  if (!ok) failures.push(name);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

async function rest(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${pub}:${sec}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// --- Seed data ---------------------------------------------------------------

const attrs = (o) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([key, v]) => ({
      key,
      value: Array.isArray(v)
        ? { arrayValue: { values: v.map((stringValue) => ({ stringValue })) } }
        : { stringValue: typeof v === "string" ? v : JSON.stringify(v) },
    }));

const ids = { session: `${run}-session`, user: `${run}-user`, research: hex(16), writer: hex(16), old: hex(16) };

async function seedTraces() {
  const now = Date.now();
  const spans = [];
  const span = (traceId, name, startAgoMs, durMs, a, parentSpanId, error) => {
    const spanId = hex(8);
    const start = now - startAgoMs;
    spans.push({
      traceId,
      spanId,
      parentSpanId,
      name,
      kind: 1,
      startTimeUnixNano: `${start}000000`,
      endTimeUnixNano: `${start + durMs}000000`,
      attributes: attrs(a),
      status: error ? { code: 2, message: error } : { code: 1 },
    });
    return spanId;
  };
  const common = (name) => ({
    "langfuse.trace.name": name,
    "session.id": ids.session,
    "user.id": ids.user,
    "langfuse.trace.tags": [run, "live-check"],
  });
  const generation = (input, output, usage, cost) => ({
    "langfuse.observation.type": "generation",
    "langfuse.observation.model.name": "gpt-4o-mini",
    "langfuse.observation.input": input,
    "langfuse.observation.output": output,
    "langfuse.observation.usage_details": usage,
    "langfuse.observation.cost_details": { total: cost },
  });

  // Trace 1: an agent that repeats a tool call, grows its context and fails once.
  const c1 = common(`${run}-research`);
  const r1 = span(ids.research, `${run}-research`, 60_000, 20_000, {
    ...c1,
    "langfuse.observation.input": { question: "How many moons does Mars have?" },
    "langfuse.observation.output": { answer: "Two" },
  });
  for (let i = 0; i < 6; i++) {
    span(ids.research, "search-web", 58_000 - i * 1000, 500, {
      ...c1,
      "langfuse.observation.type": "tool",
      "langfuse.observation.input": { q: "mars moons" },
    }, r1);
  }
  [500, 1500, 6000].forEach((input, i) =>
    span(ids.research, "plan", 50_000 - i * 2000, 1500, {
      ...c1,
      ...generation(
        [{ role: "user", content: "plan" }],
        "ok",
        { input, output: 100, output_reasoning_tokens: 300, total: input + 400 },
        0.25
      ),
    }, r1)
  );
  span(ids.research, "fetch-page", 45_000, 300, {
    ...c1,
    "langfuse.observation.level": "ERROR",
    "langfuse.observation.status_message": "upstream timeout",
  }, r1, "upstream timeout");

  // Trace 2: hand-off target whose child output leaks a fake SSN.
  const c2 = common(`${run}-writer`);
  const r2 = span(ids.writer, `${run}-writer`, 35_000, 5000, { ...c2, "langfuse.observation.input": "write it" });
  span(ids.writer, "draft", 34_000, 1000, {
    ...c2,
    ...generation("draft", "Customer SSN is 536-90-4399", { input: 200, output: 50, total: 250 }, 0.05),
  }, r2);

  // Trace 3: two days old, for the daily metrics.
  const c3 = common(`${run}-old`);
  const r3 = span(ids.old, `${run}-old`, 2 * 86_400_000, 1000, c3);
  span(ids.old, "gen", 2 * 86_400_000, 900, {
    ...c3,
    ...generation("a", "b", { input: 10, output: 10, total: 20 }, 0.1),
  }, r3);

  await rest("POST", "/api/public/otel/v1/traces", {
    resourceSpans: [
      {
        resource: { attributes: attrs({ "service.name": "live-check" }) },
        scopeSpans: [{ scope: { name: "live-check" }, spans }],
      },
    ],
  });
}

// --- Server under test -------------------------------------------------------

/** Stand-in for the AI Gateway: answers, or fails when the item says so. */
const gateway = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const bad = body.includes("please-fail");
    res.writeHead(bad ? 502 : 200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        bad
          ? { error: "model unavailable" }
          : {
              data: [{ id: "openai:test" }],
              choices: [{ message: { content: "stub answer" } }],
              usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
            }
      )
    );
  });
});

let client;
let v3 = false;
let prompts = 0;
async function connect() {
  const env = { ...process.env, MCP_TRANSPORT: "stdio" };
  if (SEED) {
    await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
    env.LANGFUSE_AI_GATEWAY_PUBLIC_URL = `http://127.0.0.1:${gateway.address().port}`;
    env.LANGFUSE_GATEWAY_KEY = hex(16);
    env.MCP_REQUIRE_WRITE_APPROVAL = "true";
    env.MCP_APPROVAL_SECRET = hex(32);
  } else {
    env.MCP_READ_ONLY = "true";
  }
  client = new Client({ name: "live-check", version: "1" }, { capabilities: { elicitation: { form: {} } } });
  // Plays the person: ticks the box and types the name shown in the prompt.
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    prompts++;
    const name = /type the name "(.*)" without quotes/.exec(req.params.message)?.[1];
    const props = req.params.requestedSchema.properties;
    const content = Object.fromEntries(
      Object.entries(props).map(([k, p]) => [k, p.type === "boolean" ? true : name])
    );
    return { action: "accept", content };
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(root, "build/src/index.js")],
      env,
      stderr: DUMP ? "inherit" : "ignore",
    })
  );
}

/** Calls a tool and returns its parsed JSON; records a failure if it errored. */
async function call(name, args = {}, { expectError = false } = {}) {
  covered.add(name);
  const t0 = Date.now();
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const ms = Date.now() - t0;
  const text = res.content.map((c) => c.text ?? "").join("\n");
  if (ms > 5000) slow.push(`${name} ${ms}ms`);
  console.log(`${name}  ${ms}ms  ${text.length} chars${res.isError ? "  (error)" : ""}`);
  if (DUMP) console.log(text.slice(0, 3000));
  if (!!res.isError !== expectError) {
    check(`${name} ${expectError ? "is refused" : "succeeds"}`, false, text.slice(0, 400));
  }
  try {
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return { text };
  }
}

/** Retries a read until ingestion has caught up. */
async function until(fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) return undefined;
    await sleep(1000);
  }
}

const observations = (q) =>
  v3 ? rest("GET", `/api/public/observations?limit=100&${q}`).then((r) => r.data) :
  rest(
    "GET",
    `/api/public/v2/observations?fromStartTime=${new Date(Date.now() - 3 * 86_400_000).toISOString()}&toStartTime=${new Date(Date.now() + 60_000).toISOString()}&limit=100&${q}`
  ).then((r) => r.data);

// --- Checks ------------------------------------------------------------------

async function readChecks() {
  await call("list-projects");
  await call("audit-langfuse-health");
  await call("audit-cnsa2-posture");
  await call("verify-audit-chain");
  if (process.env.LANGFUSE_AI_GATEWAY_PUBLIC_URL) await call("check-ai-gateway");
  const prompts = await call("get-prompts", { limit: 5 });
  const first = (prompts.data ?? prompts.prompts ?? [])[0];
  if (first?.name) {
    const p = await call("get-prompt", { name: first.name, label: "latest" });
    const v = p.version ?? p.metadata?.version;
    if (v > 1) await call("diff-prompt-versions", { name: first.name, fromVersion: v - 1, toVersion: v });
  }
  const traces = await call("list-traces", { limit: 10 });
  const id = traces.data?.[0]?.id;
  if (id) await call("get-trace", { traceId: id });
  await call("list-observations", { limit: 10 });
  const sessions = await call("list-sessions", { limit: 10 });
  const session = sessions.data?.[0]?.id ?? sessions.data?.[0]?.sessionId;
  if (session) {
    await call("get-session", { sessionId: session });
    await call("trace-agent-handoffs", { sessionId: session });
  }
  await call("get-daily-metrics");
  const datasets = await call("list-datasets");
  if (datasets.data?.[0]?.name) await call("list-dataset-runs", { datasetName: datasets.data[0].name });
  for (const t of ["list-scores", "list-score-configs", "list-annotation-queues", "list-skills"]) await call(t);
  await call("detect-agent-anomalies");
  await call("analyze-reasoning-efficiency");
  await call("forecast-spend-burn-rate");
  await call("get-usage-breakdown");
  await call("audit-model-prices");
  await call("scan-traces-for-policy-violations");
  await call("audit-evaluator-drift");
}

async function seededChecks() {
  v3 = (await rest("GET", "/api/public/health")).version.startsWith("3.");
  await seedTraces();
  const config = await rest("POST", "/api/public/score-configs", {
    name: `${run}-quality`, dataType: "NUMERIC", minValue: 0, maxValue: 1,
  });
  const queue = await rest("POST", "/api/public/annotation-queues", {
    name: `${run}-queue`, scoreConfigIds: [config.id],
  });
  await rest("POST", "/api/public/v2/datasets", { name: `${run}/set`, description: "live check" });
  const ready = await until(async () => {
    const rows = await observations(`traceId=${ids.research}`);
    return rows.length === 11 && (await observations(`traceId=${ids.old}`)).length === 2;
  });
  check("seeded traces are ingested", !!ready);

  // Prompts
  const name = `${run}/greeting`;
  await call("create-prompt", { name, type: "text", textPrompt: "Hello {{who}}", labels: ["staging"], tags: [run] });
  await call("create-prompt", { name, type: "text", textPrompt: "Hi {{who}}, welcome", labels: ["staging"], tags: [run] });
  await call("create-prompt", {
    name: `${run}/chat`, type: "chat", labels: ["production"],
    chatPrompt: [{ role: "system", content: "Be brief" }, { role: "user", content: "{{question}}" }],
  });
  await call("promote-prompt-label", { name, version: 2, newLabels: ["production"] });
  const got = await call("get-prompt", { name, arguments: { who: "Ada" } });
  check("get-prompt compiles the promoted version", JSON.stringify(got).includes("Hi Ada, welcome"), JSON.stringify(got).slice(0, 300));
  const chat = await call("get-prompt", { name: `${run}/chat`, arguments: { question: "why?" } });
  check("get-prompt compiles chat prompts", JSON.stringify(chat).includes("why?"));
  const diff = await call("diff-prompt-versions", { name, fromVersion: 1, toVersion: 2 });
  check("diff-prompt-versions shows both sides", /Hello/.test(JSON.stringify(diff)) && /welcome/.test(JSON.stringify(diff)));
  const list = await call("get-prompts", { tag: run });
  check("get-prompts filters by tag", JSON.stringify(list).includes(name) && !JSON.stringify(list).includes(`${run}/chat`), JSON.stringify(list).slice(0, 300));
  const mcpPrompts = await client.listPrompts();
  check("prompts/list exposes the prompt", mcpPrompts.prompts.some((p) => p.name === name), JSON.stringify(mcpPrompts.prompts.map((p) => p.name)));
  const mcpPrompt = await client.getPrompt({ name, arguments: { who: "Bo" } });
  check("prompts/get compiles it", JSON.stringify(mcpPrompt).includes("Hi Bo, welcome"));

  // Observability
  const traces = await call("list-traces", { tags: [run] });
  const t1 = traces.data?.find((t) => t.id === ids.research);
  check("list-traces finds both recent traces by tag", traces.data?.length === 2, `${traces.data?.length}`);
  check("list-traces sums cost over the trace", Math.abs((t1?.totalCost ?? 0) - 0.75) < 1e-6, `${t1?.totalCost}`);
  check("list-traces has name, user, session, tags",
    t1?.name === `${run}-research` && t1?.userId === ids.user && t1?.sessionId === ids.session && t1?.tags?.includes(run), JSON.stringify(t1)?.slice(0, 400));
  // Langfuse v3 lists traces and sessions itself, without these totals.
  if (!v3) check("list-traces counts child observations and errors", t1?.observationCount === 11 && t1?.errorCount === 1, JSON.stringify(t1)?.slice(0, 400));
  const byName = await call("list-traces", { name: `${run}-writer` });
  check("list-traces filters by name", byName.data?.length === 1 && byName.data[0].id === ids.writer, `${byName.data?.length}`);
  const trace = await call("get-trace", { traceId: ids.research });
  check("get-trace returns every observation", trace.trace?.observations?.length === 11, `${trace.trace?.observations?.length}`);
  check("get-trace returns the input", JSON.stringify(trace.trace?.input ?? "").includes("moons"), JSON.stringify(trace.trace?.input));
  check("get-trace keeps the tags", trace.trace?.tags?.includes(run), JSON.stringify(trace.trace?.tags));
  const page1 = await call("list-observations", { traceId: ids.research, limit: 5 });
  const cursor = page1.meta?.cursor ?? page1.cursor;
  const page2 = await call("list-observations", { traceId: ids.research, limit: 100, cursor });
  const seen = new Set([...(page1.data ?? []), ...(page2.data ?? [])].map((o) => o.id));
  check("list-observations pages without gaps", page1.data?.length === 5 && seen.size === 11, `${page1.data?.length} then ${seen.size}`);
  const errs = await call("list-observations", { traceId: ids.research, level: "ERROR" });
  check("list-observations filters by level", errs.data?.length === 1 && errs.data[0].name === "fetch-page", `${errs.data?.length}`);
  const sessions = await call("list-sessions");
  check("list-sessions groups the session", JSON.stringify(sessions.data ?? []).includes(ids.session));
  const s1 = sessions.data?.find((s) => s.id === ids.session);
  if (!v3) check("list-sessions totals the whole session", s1?.observationCount === 15 && s1?.errorCount === 1 && Math.abs(s1?.totalCost - 0.9) < 1e-6, JSON.stringify(s1));
  const session = await call("get-session", { sessionId: ids.session });
  check("get-session returns its 3 traces", session.traces?.length === 3, `${session.traces?.length}`);
  const handoffs = await call("trace-agent-handoffs", { sessionId: ids.session });
  check("trace-agent-handoffs is in time order",
    handoffs.handoffs?.map((h) => h.traceId).join() === [ids.old, ids.research, ids.writer].join(), JSON.stringify(handoffs).slice(0, 500));
  check("trace-agent-handoffs carries cost", Math.abs((handoffs.handoffs ?? []).reduce((a, h) => a + (h.costUsd ?? h.totalCost ?? h.cost ?? 0), 0) - 0.9) < 1e-6, JSON.stringify(handoffs.handoffs).slice(0, 500));
  const daily = await call("get-daily-metrics", { tags: [run] });
  check("get-daily-metrics returns rows for the tag", (daily.metrics?.data?.length ?? 0) >= 2, JSON.stringify(daily.metrics).slice(0, 400));

  // Analysis
  const anomalies = await call("detect-agent-anomalies", { traceId: ids.research });
  check("detect-agent-anomalies finds the repeated tool", JSON.stringify(anomalies).includes("search-web"), JSON.stringify(anomalies).slice(0, 500));
  check("detect-agent-anomalies measures context growth", anomalies.contextBlowupRatio === 12, `${anomalies.contextBlowupRatio}`);
  const reasoning = await call("analyze-reasoning-efficiency", { traceId: ids.research });
  check("analyze-reasoning-efficiency sees reasoning tokens", reasoning.totalReasoningTokens === 900 && reasoning.totalOutputTokens === 300, JSON.stringify(reasoning).slice(0, 500));
  const spend = await call("forecast-spend-burn-rate", { lookbackDays: 7, monthlyBudgetUsd: 0.01 });
  check("forecast-spend-burn-rate sums spend", spend.totalSpendUsd >= 0.9 && Math.abs(spend.avgDailySpendUsd * 7 - spend.totalSpendUsd) < 0.001 && spend.budgetAlert === true, JSON.stringify(spend).slice(0, 400));
  const byModel = await call("get-usage-breakdown", { groupBy: "model" });
  const mini = byModel.rows.find((r) => r.key === "gpt-4o-mini");
  check("get-usage-breakdown sums tokens and cost per model", mini?.totalTokens >= 9450 && mini.inputTokens + mini.outputTokens === mini.totalTokens && mini.costUsd >= 0.8, JSON.stringify(byModel).slice(0, 500));
  if (!v3) {
    const byTag = await call("get-usage-breakdown", { groupBy: "tag", tagPrefix: "live-" });
    check("get-usage-breakdown groups by tag", byTag.rows.length === 1 && byTag.rows[0].key === "live-check" && byTag.rows[0].costUsd >= 0.8, JSON.stringify(byTag).slice(0, 500));
    const byUser = await call("get-usage-breakdown", { groupBy: "userId" });
    check("get-usage-breakdown groups by user", byUser.rows.some((r) => r.key === ids.user), JSON.stringify(byUser).slice(0, 500));
  }
  const prices = await call("audit-model-prices");
  check("audit-model-prices reads the price list and sees the priced model", prices.priceDefinitions > 50 && prices.models.some((m) => m.model === "gpt-4o-mini" && m.status === "ok"), JSON.stringify(prices).slice(0, 600));
  const scan = await call("scan-traces-for-policy-violations", { limit: 50 });
  check("scan finds the SSN in a child observation", scan.findings?.some((f) => f.traceId === ids.writer), JSON.stringify(scan).slice(0, 400));

  // Evaluation
  await call("create-score", { traceId: ids.research, name: `${run}-quality`, value: 0.5, configId: config.id, comment: "ok" });
  await call("create-score", { traceId: ids.research, name: `${run}-pass`, value: 1, dataType: "BOOLEAN" });
  await call("create-score", { traceId: ids.research, name: `${run}-kind`, value: "good", dataType: "CATEGORICAL" });
  await call("create-score", { traceId: ids.research, name: `${run}-quality`, value: 7, configId: config.id }, { expectError: true });
  await call("create-score", { traceId: ids.research, name: `${run}-pass`, value: "yes", dataType: "BOOLEAN" }, { expectError: true });
  const scores = await until(async () => {
    const s = await call("list-scores", { name: `${run}-quality` });
    return s.data?.length === 1 ? s : undefined;
  }, 30_000);
  check("list-scores returns the created score", scores?.data?.[0]?.value === 0.5, JSON.stringify(scores ?? null).slice(0, 300));
  check("list-score-configs lists the config", JSON.stringify(await call("list-score-configs")).includes(config.id));
  check("list-annotation-queues lists the queue", JSON.stringify(await call("list-annotation-queues")).includes(queue.id));
  await call("add-to-annotation-queue", { queueId: queue.id, objectId: ids.research });
  await call("add-comment", { objectType: "TRACE", objectId: ids.research, content: "live check" });
  await call("audit-evaluator-drift");

  // Datasets
  const set = `${run}/set`;
  const item = await call("promote-trace-to-dataset", { traceId: ids.research, datasetName: set });
  check("promote-trace-to-dataset keeps the input", JSON.stringify(item.datasetItem?.input ?? "").includes("moons"), JSON.stringify(item).slice(0, 300));
  await rest("POST", "/api/public/dataset-items", { datasetName: set, input: { question: "please-fail" } });
  check("list-datasets lists the set", JSON.stringify(await call("list-datasets")).includes(set));
  const exp = await call("run-dataset-experiment", {
    datasetName: set, promptName: `${run}/chat`, model: "openai:test", runName: `${run}-exp`,
  });
  check("run-dataset-experiment records 2 items, 1 failed", exp.evaluatedItems === 2 && exp.failedItems === 1, JSON.stringify(exp).slice(0, 500));
  check("run-dataset-experiment uses the right path", exp.ingestion?.mode === (v3 ? "otel-dataset-run-items" : "otel-experiment"), JSON.stringify(exp.ingestion));
  const runs = await until(async () => {
    const r = await call("list-dataset-runs", { datasetName: set });
    return JSON.stringify(r).includes(`${run}-exp`) ? r : undefined;
  }, 45_000);
  check("list-dataset-runs shows the experiment", !!runs, "not visible after 45s");

  // Platform and skills
  await call("list-projects");
  const gw = await call("check-ai-gateway");
  check("check-ai-gateway reaches the gateway", !/"status": ?"(ERROR|FAIL)/i.test(JSON.stringify(gw)), JSON.stringify(gw).slice(0, 400));
  const health = await call("audit-langfuse-health");
  check("audit-langfuse-health read every source", health.dataSourceErrors?.length === 0, JSON.stringify(health.dataSourceErrors));
  check("audit-langfuse-health counts the failure", health.summary?.recentErrorObservations >= 1, JSON.stringify(health.summary));
  check("audit-langfuse-health sees the scored trace",
    health.summary?.tracesWithoutScores < health.summary?.recentTracesSampled, JSON.stringify(health.summary));
  await call("audit-cnsa2-posture");
  await call("verify-audit-chain");
  await call("list-skills");
  await call("get-skill", { name: `${run}/greeting` });
  await call("get-trace", { traceId: hex(16) }, { expectError: true });
  check("every write asked for approval", prompts >= 10, `${prompts} prompts`);
}

/** Stops early on a wrong key, describing its shape without printing any of it. */
async function checkKeys() {
  const shape = (label, value, prefix) => {
    const notes = [`${value.length} characters`];
    if (!value.startsWith(prefix)) notes.push(`does not start with ${prefix}`);
    if (value !== value.trim() || /\s/.test(value)) notes.push("contains whitespace");
    return `  ${label}: ${notes.join(", ")}`;
  };
  try {
    await rest("GET", "/api/public/projects");
  } catch (error) {
    if (!/HTTP 40[13]/.test(String(error))) throw error;
    console.error(`${base} refused these keys. Nothing else was run.`);
    console.error(shape("public key", pub, "pk-lf-"));
    console.error(shape("secret key", sec, "sk-lf-"));
    if (pub.startsWith("sk-lf-") && sec.startsWith("pk-lf-")) console.error("  The two keys look swapped.");
    console.error("Both keys must come from the same project on this host and still be listed under Settings, API Keys.");
    process.exit(2);
  }
}

const started = Date.now();
try {
  await checkKeys();
  await connect();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  console.log(`${tools.length} tools, ${SEED ? "seeded read/write" : "read-only"} run\n`);
  await (SEED ? seededChecks() : readChecks());
  const missed = tools.filter((t) => !covered.has(t));
  if (SEED) check("every tool was called", missed.length === 0, missed.join(", "));
  else if (missed.length) console.log(`\nNot called (nothing to read): ${missed.join(", ")}`);
} catch (error) {
  check("run completes", false, error?.stack ?? String(error));
} finally {
  await client?.close().catch(() => {});
  gateway.close();
}
if (slow.length) console.log(`\nSlower than 5s: ${slow.join(", ")}`);
console.log(`\n${covered.size} tools called in ${Math.round((Date.now() - started) / 1000)}s, ${failures.length} failure(s)`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
