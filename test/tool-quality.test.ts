/**
 * What MCP directories grade: every tool and every argument must explain
 * itself to a model that sees nothing but the tool list.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { GovernanceAuditLogger, HitlApprovalManager } from "../src/governance.js";
import { LangfuseProjectRegistry } from "../src/langfuse-client.js";
import { createLangfuseMcpServer } from "../src/server.js";
import { SelfTracer } from "../src/telemetry.js";

describe("tool definitions", () => {
  let tools: Tool[];
  let client: Client;
  before(async () => {
    const config = loadConfig({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASEURL: "https://langfuse.test" });
    const tracer = new SelfTracer({
      enabled: false, baseUrl: "https://langfuse.test", publicKey: "pk", secretKey: "sk",
      serviceName: "test", serviceVersion: "0", transport: "stdio",
    });
    const server = createLangfuseMcpServer(
      new LangfuseProjectRegistry(config), config, tracer, new GovernanceAuditLogger(undefined), new HitlApprovalManager(undefined)
    );
    client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    ({ tools } = await client.listTools());
  });
  after(() => client.close());

  it("have a kebab-case name, a title, a useful description and all four hints", () => {
    for (const t of tools) {
      assert.match(t.name, /^[a-z0-9]+(-[a-z0-9]+)+$/);
      assert.ok(t.title, t.name);
      const length = t.description?.length ?? 0;
      assert.ok(length >= 40 && length <= 1024, `${t.name}: description has ${length} characters`);
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        assert.equal(typeof t.annotations?.[hint], "boolean", `${t.name}: ${hint}`);
      }
    }
  });

  it("describe every argument", () => {
    const missing = tools.flatMap((t) =>
      Object.entries(t.inputSchema.properties ?? {})
        .filter(([, p]) => ((p as { description?: string }).description?.length ?? 0) < 10)
        .map(([name]) => `${t.name}.${name}`)
    );
    assert.deepEqual(missing, []);
  });

  it("do not share a description", () => {
    assert.equal(new Set(tools.map((t) => t.description)).size, tools.length);
  });
});
