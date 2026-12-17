import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildExperimentOtlpPayload, encodeValue } from "../src/experiments.js";

type Attr = { key: string; value: Record<string, unknown> };
type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: Attr[];
  status: { code: number; message?: string };
};

const spec = {
  experimentId: "exp-1",
  name: "prompt-v2-eval",
  datasetId: "ds-1",
  description: "Prompt p v2 on m",
  metadata: { prompt_version: 2, model: "m" },
  environment: "experiment",
};

const get = (s: Span, k: string) => s.attributes.find((a) => a.key === k)?.value;
const spansOf = (payload: Record<string, unknown>) =>
  ((payload.resourceSpans as Array<{ scopeSpans: Array<{ spans: Span[] }> }>)[0].scopeSpans[0].spans);

describe("buildExperimentOtlpPayload", () => {
  it("emits one trace per item with a root span carrying experiment and item attributes", () => {
    const { payload, traces } = buildExperimentOtlpPayload(
      spec,
      [
        { datasetItemId: "item-a", input: { q: "hi" }, expectedOutput: "hello", output: "hey", model: "m", startTimeMs: 1000, endTimeMs: 2500 },
        { datasetItemId: "item-b", input: "raw", output: "out", model: "m", startTimeMs: 3000, endTimeMs: 3100 },
      ],
      "svc"
    );
    const spans = spansOf(payload);
    assert.equal(traces.length, 2);
    assert.equal(spans.length, 4);
    assert.notEqual(traces[0].traceId, traces[1].traceId);

    const root = spans.find((s) => s.spanId === traces[0].rootSpanId)!;
    assert.equal(root.parentSpanId, undefined);
    assert.equal(root.traceId, traces[0].traceId);
    assert.deepEqual(get(root, "langfuse.experiment.id"), { stringValue: "exp-1" });
    assert.deepEqual(get(root, "langfuse.experiment.name"), { stringValue: "prompt-v2-eval" });
    assert.deepEqual(get(root, "langfuse.experiment.dataset.id"), { stringValue: "ds-1" });
    assert.deepEqual(get(root, "langfuse.experiment.item.id"), { stringValue: "item-a" });
    // root_observation_id must equal the root's own spanId
    assert.deepEqual(get(root, "langfuse.experiment.item.root_observation_id"), { stringValue: root.spanId });
    assert.deepEqual(get(root, "langfuse.observation.input"), { stringValue: JSON.stringify({ q: "hi" }) });
    assert.deepEqual(get(root, "langfuse.observation.output"), { stringValue: "hey" });
    assert.deepEqual(get(root, "langfuse.experiment.item.expected_output"), { stringValue: JSON.stringify("hello") });
    assert.deepEqual(get(root, "langfuse.experiment.metadata.prompt_version"), { intValue: "2" });
    assert.deepEqual(get(root, "langfuse.environment"), { stringValue: "experiment" });
    assert.equal((root as unknown as { startTimeUnixNano: string }).startTimeUnixNano, "1000000000");

    const child = spans.find((s) => s.parentSpanId === root.spanId)!;
    assert.equal(child.traceId, root.traceId);
    assert.deepEqual(get(child, "langfuse.observation.type"), { stringValue: "generation" });
    assert.deepEqual(get(child, "langfuse.experiment.item.id"), { stringValue: "item-a" });
    assert.deepEqual(get(child, "langfuse.experiment.item.root_observation_id"), { stringValue: root.spanId });
    assert.deepEqual(get(child, "gen_ai.request.model"), { stringValue: "m" });

    const rootB = spans.find((s) => s.spanId === traces[1].rootSpanId)!;
    assert.equal(get(rootB, "langfuse.experiment.item.expected_output"), undefined);
    assert.deepEqual(get(rootB, "langfuse.observation.input"), { stringValue: "raw" });
  });

  it("marks failed items as ERROR without an output", () => {
    const { payload } = buildExperimentOtlpPayload(
      spec,
      [{ datasetItemId: "x", input: "i", error: "HTTP 500: boom", model: "m", startTimeMs: 0, endTimeMs: 1 }],
      "svc"
    );
    const root = spansOf(payload).find((s) => !s.parentSpanId)!;
    assert.equal(root.status.code, 2);
    assert.equal(get(root, "langfuse.observation.output"), undefined);
    assert.deepEqual(get(root, "langfuse.observation.level"), { stringValue: "ERROR" });
  });

  it("encodes values like Langfuse observation IO", () => {
    assert.equal(encodeValue("s"), "s");
    assert.equal(encodeValue({ a: 1 }), '{"a":1}');
    assert.equal(encodeValue(undefined), "null");
  });
});
