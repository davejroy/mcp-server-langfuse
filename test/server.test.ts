import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig, TOOLSETS } from "../src/config.js";
import { GovernanceAuditLogger } from "../src/governance.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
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
  configureOutbound({ allowedHosts: null });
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
    elicit?: (params: { message: string }) => { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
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
  const audit = new GovernanceAuditLogger();
  const server = createLangfuseMcpServer(registry, config, tracer, audit, { grantedAccess: opts.grantedAccess });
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
    close: async () => {
      await client.close();
      await server.close();
      await registry.shutdownAll();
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
});
