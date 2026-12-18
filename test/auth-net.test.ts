import assert from "node:assert/strict";
import crypto from "node:crypto";
import type http from "node:http";
import { afterEach, describe, it } from "node:test";
import {
  accessFromScopes,
  checkJwtClaims,
  clearJwksCache,
  clientAddress,
  extractScopes,
  jwkMatchesAlg,
  verifyHttpAuth,
} from "../src/auth.js";
import { configureOutbound, OutboundBlockedError, OutboundTimeoutError, safeFetch } from "../src/net.js";
import { TokenBucketRateLimiter } from "../src/resilience.js";

const ISSUER = "https://idp.example.test";
const AUD = "https://mcp.example.test/mcp";
const JWKS = "https://idp.example.test/jwks";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  clearJwksCache();
  configureOutbound({ allowedHosts: null, timeoutMs: 15_000 });
});

function req(headers: Record<string, string>, remoteAddress = "10.0.0.5"): http.IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as http.IncomingMessage;
}

const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-384" });
const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", alg: "ES384", use: "sig" };

function sign(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "ES384", kid: "k1" }): string {
  const h = Buffer.from(JSON.stringify({ typ: "JWT", ...header })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = crypto.sign("SHA384", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${h}.${p}.${sig.toString("base64url")}`;
}

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: ISSUER, aud: AUD, sub: "alice", exp: now + 600, scope: "mcp:read", ...extra };
}

function stubJwks(): { hits: number } {
  const counter = { hits: 0 };
  globalThis.fetch = (async () => {
    counter.hits += 1;
    return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  }) as typeof fetch;
  return counter;
}

const oauth = { oauthIssuer: ISSUER, oauthAudience: AUD, oauthJwksUri: JWKS, httpPath: "/mcp" };

describe("OAuth JWT verification", () => {
  it("accepts a valid ES384 token and maps mcp:read to read access", async () => {
    stubJwks();
    const res = await verifyHttpAuth(req({ authorization: `Bearer ${sign(claims())}` }), oauth);
    assert.equal(res.authorized, true, res.reason);
    assert.equal(res.access, "read");
    assert.equal(res.clientKey, "jwks:alice");
  });

  it("maps mcp:write (scope or scp) to write access", async () => {
    stubJwks();
    const res = await verifyHttpAuth(
      req({ authorization: `Bearer ${sign(claims({ scope: undefined, scp: ["mcp:write"] }))}` }),
      oauth
    );
    assert.equal(res.access, "write");
  });

  it("refuses a token with no mcp scope unless scope enforcement is off", async () => {
    stubJwks();
    const token = sign(claims({ scope: "openid" }));
    assert.equal((await verifyHttpAuth(req({ authorization: `Bearer ${token}` }), oauth)).authorized, false);
    const relaxed = await verifyHttpAuth(req({ authorization: `Bearer ${token}` }), { ...oauth, requireScopes: false });
    assert.equal(relaxed.access, "write");
  });

  it("refuses wrong audience, expired, not-yet-valid and wrong issuer tokens", async () => {
    stubJwks();
    const now = Math.floor(Date.now() / 1000);
    for (const bad of [
      claims({ aud: "https://other.example/mcp" }),
      claims({ exp: now - 3600 }),
      claims({ nbf: now + 3600 }),
      claims({ iss: "https://evil.example" }),
    ]) {
      const res = await verifyHttpAuth(req({ authorization: `Bearer ${sign(bad)}` }), oauth);
      assert.equal(res.authorized, false, JSON.stringify(bad));
    }
  });

  it("refuses OAuth tokens when no audience is configured", async () => {
    stubJwks();
    const res = await verifyHttpAuth(req({ authorization: `Bearer ${sign(claims())}` }), {
      ...oauth,
      oauthAudience: undefined,
    });
    assert.equal(res.authorized, false);
  });

  it("refuses algorithms outside the allowlist and alg/key mismatches", async () => {
    stubJwks();
    const token = sign(claims());
    const pinned = await verifyHttpAuth(req({ authorization: `Bearer ${token}` }), { ...oauth, allowedAlgs: ["RS256"] });
    assert.equal(pinned.authorized, false);
    assert.equal(pinned.reason, "algorithm not allowed");
    // Header claims ES256 but the only key is a P-384 ES384 key.
    const swapped = await verifyHttpAuth(
      req({ authorization: `Bearer ${sign(claims(), { alg: "ES256", kid: "k1" })}` }),
      oauth
    );
    assert.equal(swapped.authorized, false);
    assert.equal(jwkMatchesAlg({ kty: "RSA" }, "ES384"), false);
    assert.equal(jwkMatchesAlg({ kty: "EC", crv: "P-256" }, "ES384"), false);
    assert.equal(jwkMatchesAlg({ kty: "EC", crv: "P-384", use: "enc" }, "ES384"), false);
    assert.equal(jwkMatchesAlg({ kty: "EC", crv: "P-384", alg: "ES384" }, "ES384"), true);
  });

  it("refuses a forged signature", async () => {
    stubJwks();
    const token = sign(claims());
    const [h, , s] = token.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify(claims({ scope: "mcp:write" }))).toString("base64url")}.${s}`;
    const res = await verifyHttpAuth(req({ authorization: `Bearer ${forged}` }), oauth);
    assert.equal(res.authorized, false);
  });

  it("static bearer tokens get write access", async () => {
    const res = await verifyHttpAuth(req({ authorization: "Bearer s3cret-token" }), {
      authToken: "s3cret-token",
      httpPath: "/mcp",
    });
    assert.equal(res.access, "write");
  });

  it("claim and scope helpers", () => {
    assert.equal(checkJwtClaims(claims(), oauth), null);
    assert.deepEqual([...extractScopes({ scope: "a mcp:read", scp: ["b"] })].sort(), ["a", "b", "mcp:read"]);
    assert.equal(accessFromScopes(new Set(["mcp:read", "mcp:write"]), true), "write");
    assert.equal(accessFromScopes(new Set(), true), null);
  });
});

describe("client address and X-Forwarded-For", () => {
  it("ignores X-Forwarded-For from an untrusted peer", () => {
    assert.equal(clientAddress(req({ "x-forwarded-for": "1.2.3.4" }, "10.0.0.5")), "10.0.0.5");
  });

  it("takes the right-most untrusted hop behind a trusted proxy", () => {
    const r = req({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, 10.0.0.9" }, "::ffff:10.0.0.9");
    assert.equal(clientAddress(r, ["10.0.0.9"]), "1.2.3.4");
  });
});

describe("rate limiter memory", () => {
  it("evicts buckets that have fully refilled", () => {
    const limiter = new TokenBucketRateLimiter(60);
    for (let i = 0; i < 100; i++) limiter.consume(`client-${i}`, 1_000);
    assert.equal(limiter.size(), 100);
    limiter.sweep(1_000 + 61_000);
    assert.equal(limiter.size(), 0);
  });

  it("caps the number of tracked clients", () => {
    const limiter = new TokenBucketRateLimiter(60, 10);
    for (let i = 0; i < 50; i++) limiter.consume(`client-${i}`, 1_000);
    assert.equal(limiter.size(), 10);
  });
});

describe("outbound policy (safeFetch)", () => {
  it("blocks hosts outside the allowlist and cloud metadata addresses", async () => {
    globalThis.fetch = (async () => new Response("ok")) as typeof fetch;
    configureOutbound({ allowedHosts: ["https://langfuse.test"] });
    assert.equal((await safeFetch("https://langfuse.test/api/public/health")).status, 200);
    await assert.rejects(safeFetch("https://evil.example/x"), OutboundBlockedError);
    configureOutbound({ allowedHosts: null });
    await assert.rejects(safeFetch("http://169.254.169.254/latest/meta-data"), OutboundBlockedError);
  });

  it("times out slow upstreams", async () => {
    globalThis.fetch = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    // AbortSignal.timeout does not hold the event loop open; a real socket would.
    const keepAlive = setTimeout(() => undefined, 5_000);
    try {
      await assert.rejects(safeFetch("https://langfuse.test/slow", { timeoutMs: 50 }), OutboundTimeoutError);
    } finally {
      clearTimeout(keepAlive);
    }
  });

  it("does not follow redirects", async () => {
    let seen: RequestInit | undefined;
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    }) as typeof fetch;
    const res = await safeFetch("https://langfuse.test/r");
    assert.equal(res.status, 302);
    assert.equal(seen?.redirect, "manual");
  });
});
