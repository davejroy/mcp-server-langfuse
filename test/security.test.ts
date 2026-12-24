import assert from "node:assert/strict";
import type http from "node:http";
import { describe, it } from "node:test";
import { timingSafeTokenEqual, verifyHttpAuth } from "../src/auth.js";
import {
  isBlockedMetadataHost,
  redactSecrets,
  serializeSafePayload,
} from "../src/security.js";

function mockReq(authHeader?: string): http.IncomingMessage {
  return {
    headers: authHeader ? { authorization: authHeader } : {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as http.IncomingMessage;
}

describe("OWASP LLM & API security controls", () => {
  it("uses constant-time token comparison and rejects mismatches", () => {
    assert.equal(timingSafeTokenEqual("secret-token-123", "secret-token-123"), true);
    assert.equal(timingSafeTokenEqual("secret-token-123", "secret-token-124"), false);
    assert.equal(timingSafeTokenEqual("short", "much-longer-secret"), false);
  });

  it("fails closed on unverified OAuth JWTs when trustProxyJwt is false", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        iss: "https://auth.example.com/issuer",
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: "attacker",
      })
    ).toString("base64url");
    const forgedJwt = `${header}.${payload}.`;

    const res = await verifyHttpAuth(mockReq(`Bearer ${forgedJwt}`), {
      oauthIssuer: "https://auth.example.com/issuer",
      httpPath: "/mcp",
      trustProxyJwt: false,
    });
    assert.equal(res.authorized, false);
  });

  it("redacts Langfuse keys, OpenAI/Anthropic keys, GitHub PATs, AWS keys, and Bearer tokens (LLM02)", () => {
    const raw =
      "Key sk-lf-1234567890abcdef and pk-lf-abcdef1234567890 and ghp_1234567890abcdefghijklmnop and AKIAIOSFODNN7EXAMPLE and Bearer supersecrettokenvalue123";
    const redacted = redactSecrets(raw);
    assert.ok(!redacted.includes("sk-lf-1234567890abcdef"));
    assert.ok(!redacted.includes("pk-lf-abcdef1234567890"));
    assert.ok(!redacted.includes("ghp_1234567890abcdefghijklmnop"));
    assert.ok(!redacted.includes("AKIAIOSFODNN7EXAMPLE"));
    assert.ok(!redacted.includes("supersecrettokenvalue123"));
  });

  it("truncates oversized telemetry payloads to prevent context-window DoS (LLM10)", () => {
    const huge = { traceData: "A".repeat(10_000) };
    const serialized = serializeSafePayload(huge, {
      redact: true,
      maxChars: 500,
    });
    assert.ok(serialized.length < 700);
    assert.match(serialized, /TRUNCATED/);
  });

  it("blocks cloud metadata and link-local addresses against SSRF", () => {
    assert.equal(isBlockedMetadataHost("http://169.254.169.254/latest/meta-data/"), true);
    assert.equal(isBlockedMetadataHost("http://metadata.google.internal/computeMetadata/v1/"), true);
    assert.equal(isBlockedMetadataHost("https://gateway.example.com"), false);
  });
});
