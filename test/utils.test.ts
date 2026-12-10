import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import {
  extractVariables,
  lintPromptTemplate,
  mapWithConcurrency,
  resolveTimeRange,
} from "../src/utils.js";

describe("extractVariables & lintPromptTemplate", () => {
  it("extracts alphanumeric and trimmed mustache variables without duplicates", () => {
    const vars = extractVariables(
      "Alert {{ alert_id }} on {{host1}} repeated {{alert_id}} and {{ step_2 }}"
    );
    assert.deepEqual(vars, ["alert_id", "host1", "step_2"]);
  });

  it("ignores invalid variable names starting with numbers", () => {
    const vars = extractVariables("Ignore {{123bad}} but keep {{good_1}}");
    assert.deepEqual(vars, ["good_1"]);
  });

  it("reports warnings for unclosed and multiline placeholders", () => {
    const lint = lintPromptTemplate("Hello {{user_name}}\nBroken {{unclosed\nline}} and {{oops");
    assert.equal(lint.valid, false);
    assert.ok(lint.warnings.length >= 1);
  });
});

describe("mapWithConcurrency", () => {
  it("preserves order while respecting the concurrency cap", async () => {
    let active = 0;
    let peak = 0;
    const input = [1, 2, 3, 4, 5, 6, 7];

    const out = await mapWithConcurrency(input, 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return n * 10;
    });

    assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70]);
    assert.ok(peak <= 3, `Expected peak concurrency <= 3, got ${peak}`);
  });
});

describe("resolveTimeRange", () => {
  it("defaults to a bounded 24-hour ISO window", () => {
    const { fromTimestamp, toTimestamp } = resolveTimeRange();
    const diffMs =
      Date.parse(toTimestamp) - Date.parse(fromTimestamp);
    assert.ok(Math.abs(diffMs - 24 * 60 * 60 * 1000) < 5000);
  });
});

describe("loadConfig", () => {
  it("fails fast when required Langfuse keys are missing", () => {
    assert.throws(() => loadConfig({}), /LANGFUSE_PUBLIC_KEY/);
  });

  it("loads valid stdio and http configurations with defaults", () => {
    const cfg = loadConfig({
      LANGFUSE_PUBLIC_KEY: "pk-lf-test",
      LANGFUSE_SECRET_KEY: "sk-lf-test",
      LANGFUSE_BASEURL: "https://langfuse.internal.example/",
      MCP_TRANSPORT: "http",
      MCP_HTTP_PORT: "4000",
      MCP_AUTH_TOKEN: "secret-token",
    });

    assert.equal(cfg.langfuseBaseUrl, "https://langfuse.internal.example");
    assert.equal(cfg.transport, "http");
    assert.equal(cfg.httpPort, 4000);
    assert.equal(cfg.httpPath, "/mcp");
    assert.equal(cfg.defaultPromptLabel, "production");
    assert.equal(cfg.promptCacheTtlSeconds, 60);
    assert.equal(cfg.maxConcurrency, 5);
    assert.equal(cfg.authToken, "secret-token");
  });
});
