/** Property-based (fuzz) tests: random input, with the rule that must always hold. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { reasoningTokens, scanTextForPolicyViolations } from "../src/governance.js";
import { redactSecrets, serializeSafePayload, truncateLongStrings } from "../src/security.js";
import { extractVariables, lintPromptTemplate } from "../src/utils.js";
import { trimSlashes } from "../src/url.js";
import { buildTraceFromObservations, compactRow, summarizeTraces, type ObservationRow } from "../src/v4-read.js";

const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
const token = (length: number) =>
  fc.string({ unit: fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"), minLength: length, maxLength: length + 20 });

const row: fc.Arbitrary<ObservationRow> = fc.record({
  id: fc.uuid(),
  traceId: fc.constantFrom("t1", "t2", "t3"),
  startTime: fc.date({ min: new Date("2020-01-01"), max: new Date("2030-01-01"), noInvalidDate: true }).map((d) => d.toISOString()),
  parentObservationId: fc.option(fc.uuid()),
  level: fc.constantFrom("DEFAULT", "ERROR"),
  totalCost: fc.option(fc.integer({ min: 0, max: 1000 })),
  input: fc.option(fc.string()),
});

describe("output handling", () => {
  it("keeps every value of a result, however often it is reused", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        assert.deepEqual(json(truncateLongStrings({ a: value, b: [value, { c: value }] }, 1_000_000)), json({ a: value, b: [value, { c: value }] }));
      })
    );
  });

  it("never exceeds the size cap by more than the notice", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), fc.integer({ min: 1, max: 200 }), (value, maxChars) => {
        assert.ok(serializeSafePayload(value, { redact: true, maxChars }).length <= maxChars + 200);
      })
    );
  });

  it("never lets a secret of a known format through", async () => {
    const secret = fc.oneof(
      token(16).map((t) => `sk-lf-${t}`),
      token(16).map((t) => `pk-lf-${t}`),
      token(20).map((t) => `sk-ant-${t}`),
      token(20).map((t) => `ghp_${t}`),
      token(20).map((t) => `Bearer ${t}`)
    );
    await fc.assert(
      fc.property(fc.string(), secret, fc.string(), (before, value, after) => {
        const raw = value.replace("Bearer ", "");
        assert.ok(!redactSecrets(`${before} ${value} ${after}`).includes(raw));
      })
    );
  });
});

describe("parsers", () => {
  it("accept any text without throwing", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 2000 }), (text) => {
        extractVariables(text);
        lintPromptTemplate(text);
        scanTextForPolicyViolations(text);
      })
    );
  });

  it("trimSlashes removes exactly the trailing slashes", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.nat(50), (text, n) => {
        assert.equal(trimSlashes(text + "/".repeat(n)), text.replace(/\/+$/, ""));
      })
    );
  });

  it("trimSlashes stays fast on hostile input", () => {
    const started = performance.now();
    trimSlashes("/".repeat(200_000) + "x");
    assert.ok(performance.now() - started < 100);
  });
});

describe("trace summaries", () => {
  it("neither lose nor invent observations, errors or cost", async () => {
    await fc.assert(
      fc.property(fc.array(row, { maxLength: 40 }), (rows) => {
        const traces = summarizeTraces(rows);
        const sum = (f: (t: (typeof traces)[number]) => number) => traces.reduce((a, t) => a + f(t), 0);
        assert.equal(sum((t) => t.observationCount), rows.length);
        assert.equal(sum((t) => t.errorCount), rows.filter((r) => r.level === "ERROR").length);
        assert.equal(sum((t) => t.totalCost), rows.reduce((a, r) => a + Number(r.totalCost ?? 0), 0));
      })
    );
  });

  it("a rebuilt trace is in time order", async () => {
    await fc.assert(
      fc.property(fc.array(row, { minLength: 1, maxLength: 20 }), (rows) => {
        const times = buildTraceFromObservations("t", rows.map((r) => ({ ...r, traceId: "t" }))).observations.map((o) => String(o.startTime));
        assert.deepEqual(times, [...times].sort());
      })
    );
  });

  it("compactRow drops only empty columns", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (r) => {
        const kept = compactRow(r);
        for (const [k, v] of Object.entries(r)) {
          const empty = v === null || v === "" || (typeof v === "object" && Object.keys(v).length === 0);
          assert.equal(Object.hasOwn(kept, k), !empty);
        }
      })
    );
  });

  it("reasoningTokens is never negative or NaN", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.constantFrom("reasoning", "output_reasoning_tokens", "output", "x"), fc.jsonValue()), (d) => {
        assert.ok(reasoningTokens(d) >= 0);
      })
    );
  });
});
