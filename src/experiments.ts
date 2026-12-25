/**
 * Langfuse v4 experiment ingestion over OTLP/HTTP JSON.
 *
 * Langfuse v4 (`events_only`) rejects legacy ingestion and `POST /api/public/dataset-run-items`.
 * Experiments are recorded instead as OpenTelemetry spans carrying `langfuse.experiment.*`
 * attributes (https://langfuse.com/integrations/native/opentelemetry/experiments). Each dataset
 * item becomes exactly one trace whose root span holds the item input, expected output and the
 * actual output. Baggage propagation is unnecessary here because every span is built by hand, so
 * the experiment and item attributes are written directly onto each span.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { boundedFetch } from "./guardrails.js";
import type { ProjectContext } from "./langfuse-client.js";
import { trimSlashes } from "./url.js";

export interface ExperimentItemResult {
  datasetItemId: string;
  input: unknown;
  expectedOutput?: unknown;
  output?: unknown;
  error?: string;
  model: string;
  startTimeMs: number;
  endTimeMs: number;
  messages?: unknown;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
}

export interface ExperimentSpec {
  experimentId: string;
  name: string;
  datasetId: string;
  description?: string;
  metadata?: Record<string, string | number | boolean>;
  environment?: string;
}

type OtlpValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

interface OtlpAttribute {
  key: string;
  value: OtlpValue;
}

export const hexId = (bytes: number): string => randomBytes(bytes).toString("hex");
export const newExperimentId = (): string => randomUUID();

const toNanos = (ms: number): string => (BigInt(Math.round(ms)) * 1_000_000n).toString();

/** Strings stay raw; everything else is JSON-encoded, matching how Langfuse reads observation IO. */
export function encodeValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function attr(key: string, value: unknown): OtlpAttribute | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: encodeValue(value) } };
}

const compact = (list: Array<OtlpAttribute | undefined>): OtlpAttribute[] =>
  list.filter((a): a is OtlpAttribute => a !== undefined);

function experimentAttributes(spec: ExperimentSpec): OtlpAttribute[] {
  return compact([
    attr("langfuse.experiment.id", spec.experimentId),
    attr("langfuse.experiment.name", spec.name),
    attr("langfuse.experiment.dataset.id", spec.datasetId),
    attr("langfuse.environment", spec.environment),
    ...Object.entries(spec.metadata ?? {}).map(([k, v]) =>
      attr(`langfuse.experiment.metadata.${k}`, v)
    ),
  ]);
}

/**
 * Builds one OTLP `ExportTraceServiceRequest` (JSON encoding) for a set of experiment items.
 * Each item yields a root span (the experiment item) and a child generation span for the model call.
 */
export function buildExperimentOtlpPayload(
  spec: ExperimentSpec,
  items: ExperimentItemResult[],
  serviceName: string
): { payload: Record<string, unknown>; traces: Array<{ datasetItemId: string; traceId: string; rootSpanId: string }> } {
  const expAttrs = experimentAttributes(spec);
  const spans: Record<string, unknown>[] = [];
  const traces: Array<{ datasetItemId: string; traceId: string; rootSpanId: string }> = [];

  for (const item of items) {
    const traceId = hexId(16);
    const rootSpanId = hexId(8);
    const genSpanId = hexId(8);
    const itemAttrs = compact([
      attr("langfuse.experiment.item.id", item.datasetItemId),
      attr("langfuse.experiment.item.root_observation_id", rootSpanId),
    ]);
    const status = item.error ? { code: 2, message: item.error.slice(0, 500) } : { code: 1 };

    spans.push({
      traceId,
      spanId: rootSpanId,
      name: "experiment-item",
      kind: 1,
      startTimeUnixNano: toNanos(item.startTimeMs),
      endTimeUnixNano: toNanos(item.endTimeMs),
      attributes: [
        ...expAttrs,
        ...itemAttrs,
        ...compact([
          attr("langfuse.trace.name", `experiment:${spec.name}`),
          attr("langfuse.observation.input", item.input),
          attr("langfuse.observation.output", item.error ? undefined : item.output),
          attr("langfuse.experiment.description", spec.description),
          attr(
            "langfuse.experiment.item.expected_output",
            item.expectedOutput === undefined ? undefined : JSON.stringify(item.expectedOutput)
          ),
          attr("langfuse.observation.level", item.error ? "ERROR" : undefined),
          attr("langfuse.observation.status_message", item.error),
        ]),
      ],
      status,
    });

    spans.push({
      traceId,
      spanId: genSpanId,
      parentSpanId: rootSpanId,
      name: "gateway-chat-completion",
      kind: 3,
      startTimeUnixNano: toNanos(item.startTimeMs),
      endTimeUnixNano: toNanos(item.endTimeMs),
      attributes: [
        ...expAttrs,
        ...itemAttrs,
        ...compact([
          attr("langfuse.observation.type", "generation"),
          attr("gen_ai.request.model", item.model),
          attr("langfuse.observation.input", item.messages),
          attr("langfuse.observation.output", item.error ? undefined : item.output),
          attr("gen_ai.usage.input_tokens", item.usage?.promptTokens),
          attr("gen_ai.usage.output_tokens", item.usage?.completionTokens),
          attr("langfuse.observation.level", item.error ? "ERROR" : undefined),
          attr("langfuse.observation.status_message", item.error),
        ]),
      ],
      status,
    });

    traces.push({ datasetItemId: item.datasetItemId, traceId, rootSpanId });
  }

  return {
    payload: {
      resourceSpans: [
        {
          resource: { attributes: compact([attr("service.name", serviceName)]) },
          scopeSpans: [{ scope: { name: serviceName, version: "experiments" }, spans }],
        },
      ],
    },
    traces,
  };
}

/** Sends an OTLP JSON payload to the Langfuse OTel endpoint. Throws on non-2xx with status and body. */
export async function postOtlpTraces(ctx: ProjectContext, payload: Record<string, unknown>): Promise<number> {
  const base = trimSlashes(ctx.profile.baseUrl);
  const res = await boundedFetch(`${base}/api/public/otel/v1/traces`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${ctx.profile.publicKey}:${ctx.profile.secretKey}`).toString("base64")}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 400);
    throw new Error(`OTLP ingestion failed: HTTP ${res.status} from /api/public/otel/v1/traces ${body}`);
  }
  return res.status;
}

/** Resolves a dataset's ID by name via the v2 datasets API (needed for `langfuse.experiment.dataset.id`). */
export async function resolveDatasetId(ctx: ProjectContext, datasetName: string): Promise<string> {
  const base = trimSlashes(ctx.profile.baseUrl);
  const res = await boundedFetch(`${base}/api/public/v2/datasets/${encodeURIComponent(datasetName)}`, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${ctx.profile.publicKey}:${ctx.profile.secretKey}`).toString("base64")}`,
    },
  });
  if (!res.ok) throw new Error(`Dataset '${datasetName}' lookup failed: HTTP ${res.status}`);
  const body = (await res.json()) as { id?: string };
  if (!body.id) throw new Error(`Dataset '${datasetName}' lookup returned no id`);
  return body.id;
}
