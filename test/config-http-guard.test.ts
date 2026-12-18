import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLoopbackHost, loadConfig } from "../src/config.js";

const base = {
  LANGFUSE_PUBLIC_KEY: "pk-lf-test",
  LANGFUSE_SECRET_KEY: "sk-lf-test",
  LANGFUSE_BASEURL: "https://langfuse.example.test",
  MCP_TRANSPORT: "http",
};

describe("Streamable HTTP fail-closed startup guard", () => {
  it("refuses a non-loopback bind with no Bearer token and no OAuth issuer", () => {
    assert.throws(
      () => loadConfig({ ...base, MCP_HTTP_HOST: "0.0.0.0" }),
      /Refusing to start Streamable HTTP .* without authentication/
    );
  });

  it("allows a non-loopback bind once MCP_AUTH_TOKEN is set", () => {
    const cfg = loadConfig({ ...base, MCP_HTTP_HOST: "0.0.0.0", MCP_AUTH_TOKEN: "t".repeat(64) });
    assert.equal(cfg.httpHost, "0.0.0.0");
    assert.equal(cfg.authToken, "t".repeat(64));
  });

  it("allows a non-loopback bind when an OAuth issuer is configured", () => {
    const cfg = loadConfig({
      ...base,
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_OAUTH_ISSUER: "https://idp.example.test",
      MCP_OAUTH_AUDIENCE: "https://mcp.example.test/mcp",
      MCP_OAUTH_JWKS_URI: "https://idp.example.test/jwks",
    });
    assert.equal(cfg.oauthIssuer, "https://idp.example.test");
  });

  it("refuses OAuth without a known audience", () => {
    assert.throws(
      () =>
        loadConfig({
          ...base,
          MCP_HTTP_HOST: "0.0.0.0",
          MCP_OAUTH_ISSUER: "https://idp.example.test",
          MCP_OAUTH_JWKS_URI: "https://idp.example.test/jwks",
        }),
      /no audience is known/
    );
  });

  it("refuses OAuth without a JWKS URI unless a verifying proxy is trusted", () => {
    const env = {
      ...base,
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_OAUTH_ISSUER: "https://idp.example.test",
      MCP_OAUTH_AUDIENCE: "aud",
    };
    assert.throws(() => loadConfig(env), /MCP_OAUTH_JWKS_URI/);
    assert.equal(loadConfig({ ...env, MCP_TRUST_PROXY_JWT: "true" }).trustProxyJwt, true);
  });

  it("allows an unauthenticated loopback bind for local development", () => {
    const cfg = loadConfig({ ...base, MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: "3099" });
    assert.equal(cfg.authToken, undefined);
    assert.deepEqual(cfg.allowedHosts, ["127.0.0.1:3099", "localhost:3099", "[::1]:3099"]);
  });

  it("honours the explicit MCP_ALLOW_UNAUTHENTICATED_HTTP override", () => {
    const cfg = loadConfig({
      ...base,
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_ALLOW_UNAUTHENTICATED_HTTP: "true",
    });
    assert.equal(cfg.allowUnauthenticatedHttp, true);
    assert.deepEqual(cfg.allowedHosts, []);
  });

  it("derives the Host allowlist from MCP_PUBLIC_URL and lets MCP_ALLOWED_HOSTS override it", () => {
    const derived = loadConfig({
      ...base,
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_AUTH_TOKEN: "x".repeat(32),
      MCP_PUBLIC_URL: "https://mcp-langfuse.example.test",
    });
    assert.deepEqual(derived.allowedHosts, ["mcp-langfuse.example.test"]);

    const explicit = loadConfig({
      ...base,
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_AUTH_TOKEN: "x".repeat(32),
      MCP_PUBLIC_URL: "https://mcp-langfuse.example.test",
      MCP_ALLOWED_HOSTS: "a.example.test, b.example.test:8443",
      MCP_CORS_ORIGIN: "https://chat.openai.com",
    });
    assert.deepEqual(explicit.allowedHosts, ["a.example.test", "b.example.test:8443"]);
    assert.deepEqual(explicit.allowedOrigins, ["https://chat.openai.com"]);
  });

  it("classifies loopback bind addresses", () => {
    for (const h of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]", "LOCALHOST"]) {
      assert.equal(isLoopbackHost(h), true, h);
    }
    for (const h of ["0.0.0.0", "::", "10.0.0.5", "192.168.1.10", "mcp.example.test"]) {
      assert.equal(isLoopbackHost(h), false, h);
    }
  });
});
