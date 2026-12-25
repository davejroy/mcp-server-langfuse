/**
 * Langfuse public REST API client.
 *
 * `@langfuse/client` v6 has no per-client `fetch` hook, so using its HTTP
 * layer would bypass this server's upstream guardrails. The request and
 * response types come from the official SDK; the transport is
 * {@link boundedFetch}, so every call has the timeout, tool-call cancellation,
 * response-size cap, concurrency limit and outbound allowlist.
 *
 * Requests are never retried here: writes are not idempotent, and reads are
 * covered by the circuit breaker. All path parameters are URL-encoded.
 */

import { randomUUID } from "node:crypto";
import type { LangfuseClient } from "@langfuse/client";
import type { LangfuseProjectProfile } from "./config.js";
import { boundedFetch } from "./guardrails.js";
import { trimSlashes } from "./url.js";

type Sdk = LangfuseClient["api"];
type Fn = (...args: never[]) => unknown;
type Req<F extends Fn, I extends number = 0> = NonNullable<Parameters<F>[I]>;
type Res<F extends Fn> = Promise<Awaited<ReturnType<F>>>;

/** Loosely typed page returned by the legacy (Langfuse v3) read endpoints. */
export interface LegacyPage {
  data: Array<Record<string, unknown>>;
  meta?: unknown;
}

/** Error raised for a non-2xx Langfuse REST response, keeping status and body. */
export class LangfuseHttpError extends Error {
  constructor(
    public readonly path: string,
    public readonly status: number,
    public readonly body: string
  ) {
    super(`Langfuse API ${stripQuery(path)} failed (HTTP ${status}): ${body.slice(0, 500)}`);
    this.name = "LangfuseHttpError";
  }
}

/**
 * The request itself was at fault: a malformed identifier, or an item Langfuse
 * refused inside a 2xx reply. `status` marks it as a client error, so it does
 * not count towards the circuit breaker.
 */
export class LangfuseRejectedError extends Error {
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = "LangfuseRejectedError";
  }
}

export function stripQuery(path: string): string {
  const idx = path.indexOf("?");
  return idx === -1 ? path : path.slice(0, idx);
}

export async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

/** Basic auth header for a project profile. */
export function basicAuth(profile: LangfuseProjectProfile): string {
  return `Basic ${Buffer.from(`${profile.publicKey}:${profile.secretKey}`).toString("base64")}`;
}

/** Joins a profile base URL and an API path. */
export function apiUrl(profile: LangfuseProjectProfile, pathWithQuery: string): string {
  return `${trimSlashes(profile.baseUrl)}${pathWithQuery}`;
}

/** Encodes one path segment. `.` and `..` would survive encoding and be resolved by URL parsing. */
function seg(value: string | number): string {
  const s = String(value);
  if (s === "" || s === "." || s === "..") {
    throw new LangfuseRejectedError(`Invalid Langfuse identifier '${s}'.`);
  }
  return encodeURIComponent(s);
}

export class LangfuseApi {
  constructor(private readonly profile: LangfuseProjectProfile) {}

  async request<T>(
    method: "GET" | "POST" | "PATCH",
    path: string,
    opts: { query?: object; body?: unknown } = {}
  ): Promise<T> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)));
      else q.set(k, String(v));
    }
    const pathWithQuery = q.size > 0 ? `${path}?${q.toString()}` : path;
    const res = await boundedFetch(apiUrl(this.profile, pathWithQuery), {
      method,
      headers: {
        Authorization: basicAuth(this.profile),
        Accept: "application/json",
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (!res.ok) throw new LangfuseHttpError(pathWithQuery, res.status, await safeText(res));
    return (await res.json()) as T;
  }

  // --- Platform -------------------------------------------------------------

  healthHealth(): Res<Sdk["health"]["health"]> {
    return this.request("GET", "/api/public/health");
  }

  projectsGet(): Res<Sdk["projects"]["get"]> {
    return this.request("GET", "/api/public/projects");
  }

  // --- Prompts --------------------------------------------------------------

  promptsList(query: Req<Sdk["prompts"]["list"]>): Res<Sdk["prompts"]["list"]> {
    return this.request("GET", "/api/public/v2/prompts", { query });
  }

  promptsGet(name: string, query: { version?: number; label?: string }): Res<Sdk["prompts"]["get"]> {
    return this.request("GET", `/api/public/v2/prompts/${seg(name)}`, { query });
  }

  promptsCreate(body: Req<Sdk["prompts"]["create"]>): Res<Sdk["prompts"]["create"]> {
    return this.request("POST", "/api/public/v2/prompts", { body });
  }

  promptVersionUpdate(
    name: string,
    version: number,
    body: { newLabels: string[] }
  ): Res<Sdk["promptVersion"]["update"]> {
    return this.request("PATCH", `/api/public/v2/prompts/${seg(name)}/versions/${seg(version)}`, { body });
  }

  // --- Datasets -------------------------------------------------------------

  datasetsList(query: Req<Sdk["datasets"]["list"]>): Res<Sdk["datasets"]["list"]> {
    return this.request("GET", "/api/public/v2/datasets", { query });
  }

  datasetsGet(name: string): Res<Sdk["datasets"]["get"]> {
    return this.request("GET", `/api/public/v2/datasets/${seg(name)}`);
  }

  datasetItemsList(query: Req<Sdk["datasetItems"]["list"]>): Res<Sdk["datasetItems"]["list"]> {
    return this.request("GET", "/api/public/dataset-items", { query });
  }

  datasetItemsCreate(body: Req<Sdk["datasetItems"]["create"]>): Res<Sdk["datasetItems"]["create"]> {
    return this.request("POST", "/api/public/dataset-items", { body });
  }

  // --- Scores ---------------------------------------------------------------

  /**
   * Creates one score. Current Langfuse takes a list and may answer 207 with
   * per-item errors; older servers take a single object and reject a list
   * with 400 (nothing written), in which case the single form is sent.
   */
  async scoreCreate(score: Req<Sdk["scores"]["create"]>[number]): Promise<unknown> {
    let res: { rejected?: number; errors?: unknown };
    try {
      res = await this.request("POST", "/api/public/scores", { body: [score] });
    } catch (error) {
      if (error instanceof LangfuseHttpError && error.status === 400) {
        return this.request("POST", "/api/public/scores", { body: score });
      }
      throw error;
    }
    if (typeof res?.rejected === "number" && res.rejected > 0) {
      throw new LangfuseRejectedError(`Langfuse rejected the score: ${JSON.stringify(res.errors ?? null).slice(0, 500)}`);
    }
    return res;
  }

  scoreConfigsGet(query: Req<Sdk["scoreConfigs"]["get"]>): Res<Sdk["scoreConfigs"]["get"]> {
    return this.request("GET", "/api/public/score-configs", { query });
  }

  scoreConfigsGetById(id: string): Res<Sdk["scoreConfigs"]["getById"]> {
    return this.request("GET", `/api/public/score-configs/${seg(id)}`);
  }

  /** Model price definitions (built-in and project-defined). */
  modelsList(query: { page?: number; limit?: number }): Promise<{
    data?: Array<{ modelName?: string; matchPattern?: string; isLangfuseManaged?: boolean }>;
    meta?: { totalPages?: number };
  }> {
    return this.request("GET", "/api/public/models", { query });
  }

  // --- Skills, annotation queues, comments ----------------------------------

  skillsList(query: Req<Sdk["skills"]["list"]>): Res<Sdk["skills"]["list"]> {
    return this.request("GET", "/api/public/skills", { query });
  }

  skillsGet(name: string, query: Req<Sdk["skills"]["get"], 1>): Res<Sdk["skills"]["get"]> {
    return this.request("GET", `/api/public/skills/${seg(name)}`, { query });
  }

  annotationQueuesList(
    query: Req<Sdk["annotationQueues"]["listQueues"]>
  ): Res<Sdk["annotationQueues"]["listQueues"]> {
    return this.request("GET", "/api/public/annotation-queues", { query });
  }

  annotationQueueItemCreate(
    queueId: string,
    body: Req<Sdk["annotationQueues"]["createQueueItem"], 1>
  ): Res<Sdk["annotationQueues"]["createQueueItem"]> {
    return this.request("POST", `/api/public/annotation-queues/${seg(queueId)}/items`, { body });
  }

  commentsCreate(body: Req<Sdk["comments"]["create"]>): Res<Sdk["comments"]["create"]> {
    return this.request("POST", "/api/public/comments", { body });
  }

  // --- Legacy endpoints (Langfuse v3 only; removed in v4) --------------------

  traceGet(traceId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/api/public/traces/${seg(traceId)}`);
  }

  traceList(query: {
    fromTimestamp?: string;
    toTimestamp?: string;
    name?: string;
    userId?: string;
    sessionId?: string;
    tags?: string[];
    limit?: number;
    page?: number;
  }): Promise<LegacyPage> {
    return this.request("GET", "/api/public/traces", { query });
  }

  sessionsGet(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/api/public/sessions/${seg(sessionId)}`);
  }

  sessionsList(query: {
    fromTimestamp?: string;
    toTimestamp?: string;
    limit?: number;
    page?: number;
  }): Promise<LegacyPage> {
    return this.request("GET", "/api/public/sessions", { query });
  }

  observationsGetMany(query: {
    fromStartTime?: string;
    toStartTime?: string;
    traceId?: string;
    name?: string;
    type?: string;
    limit?: number;
    page?: number;
  }): Promise<LegacyPage> {
    return this.request("GET", "/api/public/observations", { query });
  }

  metricsDaily(query: {
    fromTimestamp?: string;
    toTimestamp?: string;
    traceName?: string;
    userId?: string;
    tags?: string[];
    limit?: number;
    page?: number;
  }): Promise<LegacyPage> {
    return this.request("GET", "/api/public/metrics/daily", { query });
  }

  scoreV2Get(query: {
    fromTimestamp?: string;
    toTimestamp?: string;
    name?: string;
    source?: string;
    limit?: number;
    page?: number;
  }): Promise<LegacyPage> {
    return this.request("GET", "/api/public/v2/scores", { query });
  }

  datasetsGetRuns(q: { datasetName: string; limit?: number; page?: number }): Promise<unknown> {
    return this.request("GET", `/api/public/datasets/${seg(q.datasetName)}/runs`, {
      query: { limit: q.limit, page: q.page },
    });
  }

  datasetRunItemsCreate(body: {
    runName: string;
    datasetItemId: string;
    traceId: string;
    metadata?: unknown;
  }): Promise<unknown> {
    return this.request("POST", "/api/public/dataset-run-items", { body });
  }

  /**
   * Creates a trace through the batch ingestion API and returns its ID. The
   * endpoint answers 207 even when it refuses the event, so errors are checked.
   */
  async createTrace(trace: {
    name: string;
    input?: unknown;
    output?: unknown;
    metadata?: unknown;
  }): Promise<string> {
    const id = randomUUID();
    const timestamp = new Date().toISOString();
    const res = await this.request<{ errors?: unknown[] }>("POST", "/api/public/ingestion", {
      body: {
        batch: [{ id: randomUUID(), type: "trace-create", timestamp, body: { ...trace, id, timestamp } }],
      },
    });
    if (Array.isArray(res?.errors) && res.errors.length > 0) {
      throw new LangfuseRejectedError(`Langfuse rejected the trace: ${JSON.stringify(res.errors).slice(0, 500)}`);
    }
    return id;
  }
}
