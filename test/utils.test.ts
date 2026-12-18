import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildProtectedResourceMetadata,
  buildWwwAuthenticateHeader,
} from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { CircuitBreaker, TokenBucketRateLimiter } from "../src/resilience.js";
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
    const diffMs = Date.parse(toTimestamp) - Date.parse(fromTimestamp);
    assert.ok(Math.abs(diffMs - 24 * 60 * 60 * 1000) < 5000);
  });
});

describe("loadConfig", () => {
  it("fails fast when required Langfuse keys are missing", () => {
    assert.throws(() => loadConfig({}), /LANGFUSE_PUBLIC_KEY/);
  });

  it("loads multi-project, read-only, allowlist, OAuth, and resilience settings", () => {
    const cfg = loadConfig({
      LANGFUSE_PUBLIC_KEY: "pk-lf-prod",
      LANGFUSE_SECRET_KEY: "sk-lf-prod",
      LANGFUSE_BASEURL: "https://langfuse.internal.example/",
      LANGFUSE_DEFAULT_PROJECT: "prod",
      LANGFUSE_PROJECTS_JSON: JSON.stringify({
        staging: {
          publicKey: "pk-lf-stg",
          secretKey: "sk-lf-stg",
          baseUrl: "https://staging.langfuse.internal.example",
        },
      }),
      LANGFUSE_API_VERSION: "auto",
      MCP_READ_ONLY: "true",
      MCP_ENABLED_TOOLS: "get-prompts, list-traces",
      MCP_SELF_TRACE: "true",
      MCP_TRANSPORT: "http",
      MCP_HTTP_PORT: "4000",
      MCP_RATE_LIMIT_RPM: "60",
      MCP_OAUTH_ISSUER: "https://auth.example.com/application/o/mcp/",
      MCP_OAUTH_JWKS_URI: "https://auth.example.com/application/o/mcp/jwks/",
      MCP_PUBLIC_URL: "https://mcp.example.com",
    });
    // Audience defaults to the public MCP endpoint.
    assert.equal(cfg.oauthAudience, "https://mcp.example.com/mcp");
    assert.ok(cfg.outboundAllowedHosts.some((h) => h.includes("auth.example.com")));

    assert.equal(cfg.defaultProject, "prod");
    assert.deepEqual(Object.keys(cfg.projects).sort(), ["prod", "staging"]);
    assert.equal(cfg.readOnly, true);
    assert.equal(cfg.enabledTools?.has("get-prompts"), true);
    assert.equal(cfg.enabledTools?.has("create-prompt"), false);
    assert.equal(cfg.selfTrace, true);
    assert.equal(cfg.rateLimitRpm, 60);
    assert.equal(cfg.oauthIssuer, "https://auth.example.com/application/o/mcp");
  });
});

describe("resilience primitives", () => {
  it("enforces token-bucket rate limits and computes retryAfterSeconds", () => {
    const limiter = new TokenBucketRateLimiter(2);
    const t0 = 1_000_000;
    assert.equal(limiter.consume("client-a", t0).allowed, true);
    assert.equal(limiter.consume("client-a", t0).allowed, true);
    const denied = limiter.consume("client-a", t0);
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterSeconds >= 1);
  });

  it("opens circuit breaker after threshold failures and recovers after cooldown", async () => {
    const breaker = new CircuitBreaker(2, 50);
    await assert.rejects(() => breaker.execute(async () => { throw new Error("boom"); }));
    await assert.rejects(() => breaker.execute(async () => { throw new Error("boom"); }));
    assert.equal(breaker.getState(), "OPEN");
    await assert.rejects(() => breaker.execute(async () => "nope"), /circuit breaker is OPEN/);
    await new Promise((r) => setTimeout(r, 60));
    const recovered = await breaker.execute(async () => "ok");
    assert.equal(recovered, "ok");
    assert.equal(breaker.getState(), "CLOSED");
  });
});

describe("OAuth 2.1 RFC 9728 metadata", () => {
  it("builds protected resource metadata and WWW-Authenticate header", () => {
    const authCfg = {
      oauthIssuer: "https://auth.example.com/issuer",
      publicUrl: "https://mcp.example.com",
      httpPath: "/mcp",
    };
    const meta = buildProtectedResourceMetadata(authCfg);
    assert.equal(meta?.resource, "https://mcp.example.com/mcp");
    assert.deepEqual(meta?.authorization_servers, ["https://auth.example.com/issuer"]);
    assert.match(
      buildWwwAuthenticateHeader(authCfg),
      /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource"/
    );
  });
});
