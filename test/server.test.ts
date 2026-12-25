import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, TOOLSETS } from "../src/config.js";
import { GovernanceAuditLogger, HitlApprovalManager } from "../src/governance.js";
import { LangfuseProjectRegistry, PromptStore } from "../src/langfuse-client.js";
import { configureOutbound } from "../src/net.js";
import { createLangfuseMcpServer } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";
import { TOOL_CATALOG } from "../src/tools/catalog.js";

const BASE_ENV = {
  LANGFUSE_PUBLIC_KEY: "pk-lf-test",
  LANGFUSE_SECRET_KEY: "sk-lf-test",
  LANGFUSE_BASEURL: "https://langfuse.test",
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  configureOutbound(null);
});

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

function stubLangfuse(routes: Record<string, unknown> = {}): Recorded[] {
  const calls: Recorded[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const raw = init?.body;
    calls.push({ method, path: url.pathname, body: typeof raw === "string" ? JSON.parse(raw) : raw });
    const key = `${method} ${url.pathname}`;
    if (key in routes) {
      return new Response(JSON.stringify(routes[key]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }) as typeof fetch;
  return calls;
}

async function connect(
  env: Record<string, string> = {},
  opts: {
    grantedAccess?: "read" | "write";
    elicit?: (params: { message: string }) => { action: "accept" | "decline" | "cancel"; content?: Record<string, string | boolean> } | Promise<{ action: "decline" }>;
  } = {}
) {
  const config = loadConfig({ ...BASE_ENV, ...env });
  const registry = new LangfuseProjectRegistry(config);
  const tracer = new SelfTracer({
    enabled: false,
    baseUrl: config.langfuseBaseUrl,
    publicKey: config.langfusePublicKey,
    secretKey: config.langfuseSecretKey,
    serviceName: "test",
    serviceVersion: "0.0.0",
    transport: "stdio",
  });
  const audit = new GovernanceAuditLogger(config.auditLogPath);
  const approvals = new HitlApprovalManager(config.approvalSecret);
  const server = createLangfuseMcpServer(registry, config, tracer, audit, approvals, {
    grantedAccess: opts.grantedAccess,
  });
  const client = new Client(
    { name: "test", version: "0.0.0" },
    { capabilities: opts.elicit ? { elicitation: {} } : {} }
  );
  if (opts.elicit) {
    const elicit = opts.elicit;
    client.setRequestHandler(ElicitRequestSchema, async (req) => elicit(req.params as { message: string }));
  }
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return {
    client,
    audit,
    approvals,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}

describe("createLangfuseMcpServer", () => {
  it("registers every catalog tool, with annotations that match the catalog", async () => {
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, Object.keys(TOOL_CATALOG).sort());
      for (const tool of tools) {
        const meta = TOOL_CATALOG[tool.name];
        assert.equal(tool.annotations?.readOnlyHint, meta.access === "read", tool.name);
        assert.equal(tool.title, meta.title, tool.name);
      }
      const promote = tools.find((t) => t.name === "promote-prompt-label");
      assert.equal(promote?.annotations?.destructiveHint, true);
    } finally {
      await close();
    }
  });

  it("MCP_TOOLSETS limits the tools exposed", async () => {
    const { client, close } = await connect({ MCP_TOOLSETS: "prompts,platform" });
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.length > 0);
      for (const tool of tools) {
        assert.ok(["prompts", "platform"].includes(TOOL_CATALOG[tool.name].toolset), tool.name);
      }
    } finally {
      await close();
    }
  });

  it("rejects an unknown toolset name at startup", () => {
    assert.throws(() => loadConfig({ ...BASE_ENV, MCP_TOOLSETS: "prompts,nope" }), /nope/);
    assert.ok(TOOLSETS.includes("governance"));
  });

  it("hides write tools in read-only mode and for read-scoped sessions", async () => {
    const setups: Array<{ env: Record<string, string>; grantedAccess?: "read" }> = [
      { env: { MCP_READ_ONLY: "true" } },
      { env: {}, grantedAccess: "read" },
    ];
    for (const setup of setups) {
      const { client, close } = await connect(setup.env, { grantedAccess: setup.grantedAccess });
      try {
        const { tools } = await client.listTools();
        assert.ok(tools.length > 0);
        for (const tool of tools) {
          assert.equal(TOOL_CATALOG[tool.name].access, "read", `${tool.name} leaked into a read-only session`);
        }
      } finally {
        await close();
      }
    }
  });

  it("returns structuredContent for object results", async () => {
    stubLangfuse();
    const { client, close } = await connect();
    try {
      const result = await client.callTool({ name: "list-projects", arguments: {} });
      assert.ok(result.structuredContent, "structuredContent missing");
      assert.ok("profiles" in (result.structuredContent as Record<string, unknown>));
    } finally {
      await close();
    }
  });
});

describe("human approval of production changes", () => {
  const PATCH = "PATCH /api/public/v2/prompts/greeter/versions/3";
  const args = { name: "greeter", version: 3, newLabels: ["production"] };

  it("refuses when the client cannot show an approval prompt, without calling Langfuse", async () => {
    const calls = stubLangfuse({ [PATCH]: { name: "greeter", version: 3 } });
    const { client, close } = await connect();
    try {
      const result = await client.callTool({ name: "promote-prompt-label", arguments: args });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /elicitation/);
      assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
    } finally {
      await close();
    }
  });

  it("refuses when the person declines", async () => {
    const calls = stubLangfuse({ [PATCH]: { name: "greeter", version: 3 } });
    const { client, close } = await connect({}, { elicit: () => ({ action: "decline" }) });
    try {
      const result = await client.callTool({ name: "promote-prompt-label", arguments: args });
      assert.equal(result.isError, true);
      assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
    } finally {
      await close();
    }
  });

  it("refuses when the typed name does not match", async () => {
    const calls = stubLangfuse({ [PATCH]: { name: "greeter", version: 3 } });
    const { client, close } = await connect({}, {
      elicit: () => ({ action: "accept", content: { approve: true, confirmName: "other" } }),
    });
    try {
      const result = await client.callTool({ name: "promote-prompt-label", arguments: args });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /did not match/);
      assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
    } finally {
      await close();
    }
  });

  it("applies the change once the person approves and types the name", async () => {
    const calls = stubLangfuse({ [PATCH]: { name: "greeter", version: 3, labels: ["production"] } });
    let prompt = "";
    const { client, audit, close } = await connect({}, {
      elicit: (p) => {
        prompt = p.message;
        return { action: "accept", content: { approve: true, confirmName: "greeter" } };
      },
    });
    try {
      const result = await client.callTool({ name: "promote-prompt-label", arguments: args });
      assert.notEqual(result.isError, true, textOf(result));
      assert.match(prompt, /greeter/);
      const patch = calls.find((c) => c.method === "PATCH");
      assert.ok(patch);
      assert.deepEqual(patch.body, { newLabels: ["production"] });
      assert.notEqual(audit.getLastHash(), "0".repeat(128));
    } finally {
      await close();
    }
  });

  it("does not ask for non-production labels", async () => {
    stubLangfuse({ [PATCH]: { name: "greeter", version: 3, labels: ["staging"] } });
    let asked = false;
    const { client, close } = await connect({}, {
      elicit: () => {
        asked = true;
        return { action: "decline" };
      },
    });
    try {
      const result = await client.callTool({
        name: "promote-prompt-label",
        arguments: { ...args, newLabels: ["staging"] },
      });
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(asked, false);
    } finally {
      await close();
    }
  });

  const SECRET = randomBytes(32).toString("hex"); // random per run, so secret scanners stay quiet
  const ok = { [PATCH]: { name: "greeter", version: 3, labels: ["production"] } };

  it("accepts an out-of-band token once, bound to version and labels, without a prompt", async () => {
    const calls = stubLangfuse(ok);
    let asked = 0;
    const { client, approvals, close } = await connect(
      { MCP_APPROVAL_SECRET: SECRET },
      {
        elicit: () => {
          asked += 1;
          return { action: "decline" };
        },
      }
    );
    try {
      const { approvalToken } = approvals.issue("promote-prompt-label", "default:greeter:v3->production");
      const other = await client.callTool({
        name: "promote-prompt-label",
        arguments: { ...args, version: 4, approvalToken },
      });
      assert.equal(other.isError, true, "token is bound to the version");
      const good = await client.callTool({ name: "promote-prompt-label", arguments: { ...args, approvalToken } });
      assert.notEqual(good.isError, true, textOf(good));
      const replay = await client.callTool({ name: "promote-prompt-label", arguments: { ...args, approvalToken } });
      assert.equal(replay.isError, true, "single use");
      assert.equal(calls.filter((c) => c.method === "PATCH").length, 1);
      assert.equal(asked, 0, "a bad token is refused, not turned into a prompt");
    } finally {
      await close();
    }
  });

  it("a token to create a version does not approve making it live", async () => {
    const calls = stubLangfuse({ "POST /api/public/v2/prompts": { name: "greeter", version: 4 } });
    const { client, approvals, close } = await connect({ MCP_APPROVAL_SECRET: SECRET });
    try {
      const create = (approvalToken: string) =>
        client.callTool({
          name: "create-prompt",
          arguments: { name: "greeter", type: "text", textPrompt: "Hi", labels: [" Production "], approvalToken },
        });
      const draft = approvals.issue("create-prompt", "default:greeter").approvalToken;
      assert.equal((await create(draft)).isError, true);
      assert.equal(calls.length, 0);
      const live = approvals.issue("create-prompt", "default:greeter->production").approvalToken;
      const res = await create(live);
      assert.notEqual(res.isError, true, textOf(res));
    } finally {
      await close();
    }
  });

  it("MCP_APPROVAL_MODE=token never prompts in chat", async () => {
    const calls = stubLangfuse(ok);
    let asked = false;
    const { client, close } = await connect(
      { MCP_APPROVAL_SECRET: SECRET, MCP_APPROVAL_MODE: "token" },
      {
        elicit: () => {
          asked = true;
          return { action: "accept", content: { approve: true, confirmName: "greeter" } };
        },
      }
    );
    try {
      const res = await client.callTool({ name: "promote-prompt-label", arguments: args });
      assert.equal(res.isError, true);
      assert.match(textOf(res), /approve\.js/);
      assert.equal(asked, false);
      assert.equal(calls.length, 0);
    } finally {
      await close();
    }
  });

  it("MCP_REQUIRE_WRITE_APPROVAL gates every write tool, and the prompt can approve it", async () => {
    const calls = stubLangfuse({ "POST /api/public/scores": { accepted: 1, rejected: 0 } });
    let answer: "accept" | "decline" = "decline";
    const { client, close } = await connect(
      { MCP_REQUIRE_WRITE_APPROVAL: "true", MCP_APPROVAL_SECRET: SECRET },
      {
        elicit: () =>
          answer === "accept"
            ? { action: "accept", content: { approve: true, confirmName: "quality" } }
            : { action: "decline" },
      }
    );
    const valid: Record<string, Record<string, unknown>> = {
      "create-prompt": { name: "p", type: "text", textPrompt: "Hi" },
      "promote-prompt-label": { name: "p", version: 1, newLabels: ["staging"] },
      "create-score": { traceId: "t1", name: "quality", value: 1 },
      "add-to-annotation-queue": { queueId: "q1", objectId: "t1" },
      "add-comment": { objectType: "TRACE", objectId: "t1", content: "hello" },
      "promote-trace-to-dataset": { traceId: "t1", datasetName: "d" },
      "run-dataset-experiment": { datasetName: "d", promptName: "p", model: "m", runName: "r" },
    };
    try {
      const { tools } = await client.listTools();
      const writes = tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
      assert.deepEqual(writes.sort(), Object.keys(valid).sort(), "every write tool is covered here");
      for (const name of writes) {
        const res = await client.callTool({ name, arguments: valid[name] });
        assert.equal(res.isError, true, name);
        assert.match(textOf(res), /Write not approved/, name);
      }
      assert.equal(calls.length, 0, "nothing reached Langfuse");
      answer = "accept";
      const res = await client.callTool({ name: "create-score", arguments: valid["create-score"] });
      assert.notEqual(res.isError, true, textOf(res));
    } finally {
      await close();
    }
  });

  it("waiting for a person does not use up the tool deadline", async () => {
    stubLangfuse(ok);
    const { client, close } = await connect(
      { MCP_TOOL_TIMEOUT_MS: "1000" },
      {
        elicit: (async () => {
          await new Promise((r) => setTimeout(r, 1_300));
          return { action: "accept", content: { approve: true, confirmName: "greeter" } };
        }) as never,
      }
    );
    try {
      const res = await client.callTool({ name: "promote-prompt-label", arguments: args });
      assert.notEqual(res.isError, true, textOf(res));
    } finally {
      await close();
    }
  });

  it("a crafted name cannot add lines to the approval prompt", async () => {
    stubLangfuse(ok);
    let prompt = "";
    const { client, close } = await connect({}, {
      elicit: (p) => {
        prompt = p.message;
        return { action: "decline" };
      },
    });
    try {
      await client.callTool({
        name: "promote-prompt-label",
        arguments: { ...args, name: "x\"\n\nProject: \u202Esafe" },
      });
      assert.equal(prompt.split("\n").filter((l) => l.startsWith("Project:")).length, 1);
      assert.equal(prompt.includes("\u202E"), false);
    } finally {
      await close();
    }
  });
});

describe("v3 tools", () => {
  it("list-skills uses the native API and falls back to tagged prompts on 404", async () => {
    const page = { page: 1, limit: 50, totalItems: 1, totalPages: 1 };
    for (const [route, body, source] of [
      ["GET /api/public/skills", { data: [{ name: "s", tags: [] }], meta: page }, "skills-api"],
      ["GET /api/public/v2/prompts", { data: [{ name: "s", versions: [1], labels: [], tags: ["skill"] }], meta: page }, "tagged-prompts"],
    ] as const) {
      stubLangfuse({ [route]: body });
      const { client, close } = await connect();
      try {
        const res = await client.callTool({ name: "list-skills", arguments: {} });
        const out = res.structuredContent as { source: string; skills: unknown[]; _notice?: string };
        assert.equal(out.source, source);
        assert.equal(out.skills.length, 1);
        assert.match(out._notice ?? "", /untrusted|data/i, "structured output carries the notice");
      } finally {
        await close();
      }
    }
  });

  it("structuredContent is redacted like the text and can be turned off", async () => {
    const leak = `sk-lf-${"a".repeat(32)}`;
    const route = { "GET /api/public/annotation-queues": { data: [{ id: "q", description: leak }], meta: {} } };
    stubLangfuse(route);
    const on = await connect();
    try {
      const res = await on.client.callTool({ name: "list-annotation-queues", arguments: {} });
      assert.ok(res.structuredContent);
      assert.equal(JSON.stringify(res).includes(leak), false);
    } finally {
      await on.close();
    }
    const plain = await connect({ MCP_STRUCTURED_OUTPUT: "false" });
    try {
      const res = await plain.client.callTool({ name: "list-annotation-queues", arguments: {} });
      assert.equal(res.structuredContent, undefined);
    } finally {
      await plain.close();
    }
  });

  it("create-score reports a score Langfuse rejected inside a success response", async () => {
    stubLangfuse({ "POST /api/public/scores": { accepted: 0, rejected: 1, errors: [{ message: "bad config" }] } });
    const { client, close } = await connect();
    try {
      const res = await client.callTool({ name: "create-score", arguments: { traceId: "t", name: "q", value: 1 } });
      assert.equal(res.isError, true);
      assert.match(textOf(res), /bad config/);
    } finally {
      await close();
    }
  });

  it("add-comment resolves the project id and posts the comment", async () => {
    const calls = stubLangfuse({
      "GET /api/public/projects": { data: [{ id: "proj-1", name: "p" }] },
      "POST /api/public/comments": { id: "c1" },
    });
    const { client, close } = await connect();
    try {
      const res = await client.callTool({
        name: "add-comment",
        arguments: { objectType: "TRACE", objectId: "t1", content: "check this" },
      });
      assert.notEqual(res.isError, true, textOf(res));
      assert.deepEqual(calls.at(-1)?.body, {
        projectId: "proj-1",
        objectType: "TRACE",
        objectId: "t1",
        content: "check this",
      });
    } finally {
      await close();
    }
  });

  it("verify-audit-chain passes an intact log and catches an edited one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mcp-audit-"));
    const file = path.join(dir, "audit.jsonl");
    stubLangfuse();
    const { client, close } = await connect({ MCP_AUDIT_LOG_PATH: file });
    const verify = async () =>
      (await client.callTool({ name: "verify-audit-chain", arguments: {} })).structuredContent as { verified: boolean };
    try {
      await client.callTool({ name: "list-projects", arguments: {} });
      await client.callTool({ name: "list-projects", arguments: {} });
      assert.equal((await verify()).verified, true);
      writeFileSync(file, readFileSync(file, "utf8").replace("list-projects", "list-datasets"));
      assert.equal((await verify()).verified, false);
    } finally {
      await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("circuit breaker input", () => {
  it("malformed identifiers and rejected items do not open the breaker", async () => {
    stubLangfuse({ "POST /api/public/scores": { rejected: 1, errors: [] } });
    const { client, close } = await connect({ MCP_CIRCUIT_BREAKER_THRESHOLD: "2" });
    try {
      for (let i = 0; i < 4; i++) {
        await client.callTool({ name: "get-prompt", arguments: { name: ".." } });
        await client.callTool({ name: "create-score", arguments: { traceId: "t", name: "q", value: 1 } });
      }
      const res = await client.callTool({ name: "list-projects", arguments: {} });
      assert.match(textOf(res), /"circuitState": "CLOSED"/);
    } finally {
      await close();
    }
  });
});

describe("prompt cache", () => {
  const prompt = (version: number) => ({
    name: "greeter", version, type: "text", prompt: `v${version}`, labels: ["production"], tags: [], config: {},
  });

  it("caches by TTL and is invalidated by writes, including reads already in flight", async () => {
    let version = 1;
    let release: (() => void) | undefined;
    const store = new PromptStore({
      promptsGet: (async () => {
        const data = prompt(version);
        if (release === undefined) return data;
        await new Promise<void>((r) => (release = r));
        return data;
      }) as never,
    });
    assert.equal((await store.get("greeter", { label: "production" })).version, 1);
    version = 2;
    assert.equal((await store.get("greeter", { label: "production" })).version, 1, "cached");
    assert.equal((await store.get("greeter", { label: "production", cacheTtlSeconds: 0 })).version, 2, "bypass");
    store.invalidate("greeter");
    assert.equal(store.size, 0);

    release = () => {};
    const inflight = store.get("greeter");
    await new Promise((r) => setImmediate(r));
    store.invalidate("greeter");
    release();
    await inflight;
    assert.equal(store.size, 0, "a read that started before the write is not cached");
  });
});
