import assert from "node:assert/strict";
import crypto from "node:crypto";
import type http from "node:http";
import { afterEach, describe, it } from "node:test";
import {
  accessFromScopes,
  clearJwksCache,
  clientIp,
  extractScopes,
  jwkMatchesAlg,
  verifyHttpAuth,
} from "../src/auth.js";
import { boundedFetch } from "../src/guardrails.js";
import { assertOutboundAllowed, configureOutbound, normalizeHostEntry, OutboundBlockedError } from "../src/net.js";

const ISSUER = "https://idp.example.test";
const AUD = "https://mcp.example.test/mcp";
const JWKS = "https://idp.example.test/jwks";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  clearJwksCache();
  configureOutbound(null);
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
    assert.equal(res.authorized, true);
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
    const refused = await verifyHttpAuth(req({ authorization: `Bearer ${token}` }), oauth);
    assert.equal(refused.authorized, false);
    assert.equal(refused.insufficientScope, true, "reported as 403, not 401");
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
    assert.deepEqual([...extractScopes({ scope: "a mcp:read", scp: ["b"] })].sort(), ["a", "b", "mcp:read"]);
    assert.equal(accessFromScopes(new Set(["mcp:read", "mcp:write"]), true), "write");
    assert.equal(accessFromScopes(new Set(), true), null);
  });
});

describe("JWKS key rotation", () => {
  it("refetches once for an unknown kid, then waits", async () => {
    const counter = stubJwks();
    const auth = (kid: string) =>
      verifyHttpAuth(req({ authorization: `Bearer ${sign(claims(), { alg: "ES384", kid })}` }), oauth);
    assert.equal((await auth("k1")).authorized, true);
    for (let i = 0; i < 5; i++) assert.equal((await auth("rotated")).authorized, false);
    assert.equal(counter.hits, 1, "a fresh key set is not refetched, so bad kids cannot flood the IdP");
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 61_000;
      await auth("rotated");
      await auth("rotated");
    } finally {
      Date.now = realNow;
    }
    assert.equal(counter.hits, 2);
  });
});

describe("client address and X-Forwarded-For", () => {
  it("ignores X-Forwarded-For from an untrusted peer", () => {
    assert.equal(clientIp(req({ "x-forwarded-for": "1.2.3.4" }, "10.0.0.5"), true, ["10.0.0.9"]), "10.0.0.5");
  });

  it("takes the right-most untrusted hop behind a trusted proxy", () => {
    const r = req({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, 10.0.0.9" }, "::ffff:10.0.0.9");
    assert.equal(clientIp(r, false, ["10.0.0.9"]), "1.2.3.4");
  });
});

describe("outbound policy", () => {
  it("blocks hosts outside the allowlist and cloud metadata addresses", async () => {
    globalThis.fetch = (async () => new Response("ok")) as typeof fetch;
    configureOutbound(["https://langfuse.test"]);
    assert.equal((await boundedFetch("https://langfuse.test/api/public/health")).status, 200);
    await assert.rejects(boundedFetch("https://evil.example/x"), OutboundBlockedError);
    await assert.rejects(boundedFetch("https://langfuse.test.evil.example/x"), OutboundBlockedError);
    await assert.rejects(boundedFetch("https://langfuse.test@evil.example/x"), OutboundBlockedError);
    configureOutbound(["http://169.254.169.254"]);
    await assert.rejects(
      boundedFetch("http://169.254.169.254/latest/meta-data"),
      OutboundBlockedError,
      "metadata is refused even when listed"
    );
    configureOutbound(null);
    assert.throws(() => assertOutboundAllowed("file:///etc/passwd"), OutboundBlockedError);
  });

  it("an entry with a port allows only that port", () => {
    configureOutbound(["http://langfuse-web:3000", "idp.test"]);
    assertOutboundAllowed("http://langfuse-web:3000/x");
    assert.throws(() => assertOutboundAllowed("http://langfuse-web:9000/x"), OutboundBlockedError);
    assertOutboundAllowed("https://idp.test:8443/x");
    assert.equal(normalizeHostEntry("HTTPS://Langfuse.Test/path"), "langfuse.test");
    assert.equal(normalizeHostEntry("[::1]:3000"), "::1:3000");
  });

  it("does not follow redirects", async () => {
    let seen: RequestInit | undefined;
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(null, { status: 302, headers: { Location: "https://evil.example" } });
    }) as typeof fetch;
    const res = await boundedFetch("https://langfuse.test/r");
    assert.equal(res.status, 302);
    assert.equal(seen?.redirect, "manual");
  });
});
