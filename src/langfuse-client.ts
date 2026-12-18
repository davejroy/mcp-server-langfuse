/**
 * Multi-project Langfuse client registry.
 *
 * - Current endpoints (prompts, datasets, scores, score configs, health,
 *   projects, skills, annotation queues, comments) go through the official
 *   `@langfuse/client` v6 SDK.
 * - Langfuse v4 read endpoints (v2 observations, v2 metrics, v3 scores,
 *   experiments) go through `fetchWithFallback`, which falls back to the
 *   legacy v1 endpoints in {@link LegacyApi} on Langfuse v3 servers.
 * - Every call has a timeout and runs through a per-project circuit breaker.
 */

import { LangfuseClient } from "@langfuse/client";
import type { LangfuseProjectProfile, ServerConfig } from "./config.js";
import { safeFetch } from "./net.js";
import { CircuitBreaker } from "./resilience.js";

/** Which read API generation served a response. */
export type ReadApiVersion = "v2" | "v3" | "experiments" | "v1-fallback";

/** HTTP statuses that mean "this endpoint does not exist on this server". */
const FALLBACK_STATUSES = new Set([404, 405, 501]);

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

function stripQuery(path: string): string {
  const idx = path.indexOf("?");
  return idx === -1 ? path : path.slice(0, idx);
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

/**
 * Turns anything thrown by fetch or the Langfuse SDK into a readable message.
 * Handles raw fetch `Response` objects and the SDK's typed API errors
 * (`statusCode` + `body`).
 */
export async function describeError(error: unknown): Promise<string> {
  if (isResponseLike(error)) {
    const body = await safeText(error as unknown as Response);
    return `HTTP ${error.status}${error.statusText ? ` ${error.statusText}` : ""}${error.url ? ` (${stripQuery(error.url)})` : ""}${body ? `: ${body.slice(0, 300)}` : ""}`;
  }
  const api = sdkErrorStatus(error);
  if (api) return api;
  if (error instanceof Error) return error.message;
  return String(error ?? "Unknown error");
}

/** Formats `@langfuse/core` API errors (`statusCode`, `body`) when present. */
export function sdkErrorStatus(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const e = error as { statusCode?: unknown; body?: unknown; message?: unknown };
  if (typeof e.statusCode !== "number") return null;
  const body =
    typeof e.body === "string" ? e.body : e.body !== undefined ? JSON.stringify(e.body) : "";
  return `HTTP ${e.statusCode}${body ? `: ${body.slice(0, 300)}` : typeof e.message === "string" ? `: ${e.message}` : ""}`;
}

/** Duck-types a fetch `Response` (works across undici/global Response realms). */
export function isResponseLike(
  value: unknown
): value is { status: number; statusText?: string; url?: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { status?: unknown }).status === "number" &&
    typeof (value as { text?: unknown }).text === "function" &&
    "headers" in (value as object)
  );
}

/** Per-call options passed to `@langfuse/core` API methods. */
export interface ApiRequestOptions {
  timeoutInSeconds: number;
  maxRetries: number;
}

export interface ProjectContext {
  name: string;
  profile: LangfuseProjectProfile;
  client: LangfuseClient;
  legacy: LegacyApi;
  breaker: CircuitBreaker;
  /**
   * Runs an SDK API call through the circuit breaker with this server's
   * timeout and retry budget: `ctx.call((o) => ctx.client.api.prompts.list({}, o))`.
   */
  call<T>(fn: (opts: ApiRequestOptions) => Promise<T>): Promise<T>;
}

/** Basic auth header for a project profile. */
export function basicAuth(profile: LangfuseProjectProfile): string {
  return `Basic ${Buffer.from(`${profile.publicKey}:${profile.secretKey}`).toString("base64")}`;
}

/** Joins a profile base URL and an API path. */
export function apiUrl(profile: LangfuseProjectProfile, pathWithQuery: string): string {
  return `${profile.baseUrl.replace(/\/+$/, "")}${pathWithQuery}`;
}

/**
 * Raw REST client for Langfuse endpoints that `@langfuse/client` v6 no longer
 * wraps: the legacy v1 reads removed in Langfuse v4 but still served by
 * Langfuse v3 (`/traces`, `/sessions`, `/observations`, `/metrics/daily`,
 * `/scores`, `/datasets/{name}/runs`, `/dataset-run-items`, `/ingestion`).
 * Method names mirror the v3 SDK so fallback call sites read the same.
 */
export class LegacyApi {
  constructor(private readonly profile: LangfuseProjectProfile) {}

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    query?: Record<string, unknown>,
    body?: unknown
  ): Promise<T> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) v.forEach((x) => q.append(k, String(x)));
      else q.set(k, String(v));
    }
    const pathWithQuery = q.size > 0 ? `${path}?${q.toString()}` : path;
    const res = await safeFetch(apiUrl(this.profile, pathWithQuery), {
      method,
      headers: {
        Authorization: basicAuth(this.profile),
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new LangfuseHttpError(pathWithQuery, res.status, await safeText(res));
    return (await res.json()) as T;
  }

  traceGet(traceId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/api/public/traces/${encodeURIComponent(traceId)}`);
  }

  traceList(q: {
    fromTimestamp?: string;
    toTimestamp?: string;
    name?: string;
    userId?: string;
    sessionId?: string;
    tags?: string[];
    limit?: number;
    page?: number;
  }): Promise<{ data: Array<Record<string, unknown>>; meta?: unknown }> {
    return this.request("GET", "/api/public/traces", q);
  }

  sessionsGet(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/api/public/sessions/${encodeURIComponent(sessionId)}`);
  }

  sessionsList(q: {
    fromTimestamp?: string;
    toTimestamp?: string;
    limit?: number;
    page?: number;
  }): Promise<{ data: Array<Record<string, unknown>>; meta?: unknown }> {
    return this.request("GET", "/api/public/sessions", q);
  }

  observationsGetMany(q: {
    fromStartTime?: string;
    toStartTime?: string;
    traceId?: string;
    name?: string;
    type?: string;
    limit?: number;
    page?: number;
  }): Promise<{ data: Array<Record<string, unknown> & { level?: string }>; meta?: unknown }> {
    return this.request("GET", "/api/public/observations", q);
  }

  metricsDaily(q: {
    fromTimestamp?: string;
    toTimestamp?: string;
    traceName?: string;
    userId?: string;
    tags?: string[];
    limit?: number;
    page?: number;
  }): Promise<{ data: Array<Record<string, unknown>>; meta?: unknown }> {
    return this.request("GET", "/api/public/metrics/daily", q);
  }

  scoreGet(q: {
    fromTimestamp?: string;
    toTimestamp?: string;
    name?: string;
    source?: string;
    limit?: number;
    page?: number;
  }): Promise<{ data: Array<Record<string, unknown>>; meta?: unknown }> {
    return this.request("GET", "/api/public/scores", q);
  }

  datasetsGetRuns(q: {
    datasetName: string;
    limit?: number;
    page?: number;
  }): Promise<unknown> {
    return this.request(
      "GET",
      `/api/public/datasets/${encodeURIComponent(q.datasetName)}/runs`,
      { limit: q.limit, page: q.page }
    );
  }

  datasetRunItemsCreate(body: {
    runName: string;
    datasetItemId: string;
    traceId: string;
    metadata?: unknown;
  }): Promise<unknown> {
    return this.request("POST", "/api/public/dataset-run-items", undefined, body);
  }

  /** Creates a trace through the batch ingestion API (Langfuse v3 path). */
  async createTrace(trace: {
    id: string;
    name: string;
    input?: unknown;
    output?: unknown;
    metadata?: unknown;
  }): Promise<void> {
    await this.request("POST", "/api/public/ingestion", undefined, {
      batch: [
        {
          id: crypto.randomUUID(),
          type: "trace-create",
          timestamp: new Date().toISOString(),
          body: { ...trace, timestamp: new Date().toISOString() },
        },
      ],
    });
  }
}

/**
 * Manages one or more named Langfuse project profiles and wraps API calls with
 * a per-project circuit breaker plus Langfuse v4 read endpoints with v1 fallback.
 */
export class LangfuseProjectRegistry {
  private readonly projects = new Map<string, ProjectContext>();
  public readonly defaultProjectName: string;

  constructor(private readonly config: ServerConfig) {
    this.defaultProjectName = config.defaultProject;
    const timeoutInSeconds = Math.max(1, Math.round(config.httpTimeoutMs / 1000));
    for (const [name, profile] of Object.entries(config.projects)) {
      const breaker = new CircuitBreaker(
        config.circuitBreakerThreshold,
        config.circuitBreakerCooldownMs
      );
      this.projects.set(name, {
        name,
        profile,
        client: new LangfuseClient({
          publicKey: profile.publicKey,
          secretKey: profile.secretKey,
          baseUrl: profile.baseUrl,
          timeout: timeoutInSeconds,
        }),
        legacy: new LegacyApi(profile),
        breaker,
        call: (fn) => breaker.execute(() => fn({ timeoutInSeconds, maxRetries: 1 })),
      });
    }
  }

  /**
   * Lists configured project profile names (never exposes secrets).
   */
  listProfiles(): Array<{
    name: string;
    baseUrl: string;
    isDefault: boolean;
    circuitState: string;
  }> {
    return Array.from(this.projects.values()).map((ctx) => ({
      name: ctx.name,
      baseUrl: ctx.profile.baseUrl,
      isDefault: ctx.name === this.defaultProjectName,
      circuitState: ctx.breaker.getState(),
    }));
  }

  /** Resolves a named project profile (or the default profile when omitted). */
  get(projectName?: string): ProjectContext {
    const key = projectName?.trim() || this.defaultProjectName;
    const ctx = this.projects.get(key);
    if (!ctx) {
      throw new Error(
        `Unknown Langfuse project profile '${key}'. Available profiles: ${Array.from(this.projects.keys()).join(", ")}`
      );
    }
    return ctx;
  }

  /**
   * Executes a Langfuse REST GET against a Langfuse v4 read endpoint.
   *
   * Version modes:
   * - `v1`:   skip the v4 endpoint and call `fallbackFn` (legacy v1 API).
   * - `v4`:   call the v4 endpoint only; never fall back.
   * - `auto`: call the v4 endpoint; fall back to `fallbackFn` when the server
   *           answers 404/405/501 (endpoint unknown, i.e. Langfuse v3) or the
   *           request fails at the network level. Other HTTP errors (400, 401,
   *           500, ...) are surfaced as-is so they are not masked by a v1 404.
   */
  async fetchWithFallback<T>(
    ctx: ProjectContext,
    pathWithQuery: string,
    fallbackFn: () => Promise<T>,
    primaryLabel: Exclude<ReadApiVersion, "v1-fallback"> = "v2"
  ): Promise<{ apiVersion: ReadApiVersion; data: T }> {
    return ctx.breaker.execute(async () => {
      if (this.config.apiVersion === "v1") {
        return { apiVersion: "v1-fallback", data: await fallbackFn() };
      }

      let res: Response;
      try {
        res = await safeFetch(apiUrl(ctx.profile, pathWithQuery), {
          headers: { Authorization: basicAuth(ctx.profile), Accept: "application/json" },
        });
      } catch (err) {
        if (this.config.apiVersion === "auto") {
          return this.runFallback(pathWithQuery, err, fallbackFn);
        }
        throw err;
      }

      if (FALLBACK_STATUSES.has(res.status) && this.config.apiVersion === "auto") {
        const primaryError = new LangfuseHttpError(
          pathWithQuery,
          res.status,
          await safeText(res)
        );
        return this.runFallback(pathWithQuery, primaryError, fallbackFn);
      }
      if (!res.ok) {
        throw new LangfuseHttpError(pathWithQuery, res.status, await safeText(res));
      }
      return { apiVersion: primaryLabel, data: (await res.json()) as T };
    });
  }

  /** Alias for {@link fetchWithFallback} with the `v2` label. */
  async fetchV2WithFallback<T>(
    ctx: ProjectContext,
    pathWithQuery: string,
    fallbackFn: () => Promise<T>
  ): Promise<{ apiVersion: ReadApiVersion; data: T }> {
    return this.fetchWithFallback(ctx, pathWithQuery, fallbackFn, "v2");
  }

  private async runFallback<T>(
    pathWithQuery: string,
    primaryError: unknown,
    fallbackFn: () => Promise<T>
  ): Promise<{ apiVersion: ReadApiVersion; data: T }> {
    try {
      return { apiVersion: "v1-fallback", data: await fallbackFn() };
    } catch (fallbackError) {
      throw new Error(
        `Langfuse read failed on both API generations. v4 ${stripQuery(pathWithQuery)}: ${await describeError(primaryError)} | v1 fallback: ${await describeError(fallbackError)}`
      );
    }
  }

  /** Flushes and shuts down all Langfuse SDK clients cleanly. */
  async shutdownAll(): Promise<void> {
    await Promise.all(
      Array.from(this.projects.values()).map((ctx) => ctx.client.shutdown())
    );
  }
}

/**
 * Fetches a prompt through the SDK prompt cache. The SDK picks the client
 * class from the server's `type` field at runtime; the cast only widens the
 * static type to cover both.
 */
export async function getPromptClient(
  ctx: ProjectContext,
  name: string,
  opts: { version?: number; label?: string; cacheTtlSeconds?: number }
): Promise<import("@langfuse/client").ChatPromptClient | import("@langfuse/client").TextPromptClient> {
  return ctx.breaker.execute(() =>
    ctx.client.prompt.get(name, {
      version: opts.version,
      label: opts.version !== undefined ? undefined : opts.label || undefined,
      cacheTtlSeconds: opts.cacheTtlSeconds,
    })
  ) as Promise<
    import("@langfuse/client").ChatPromptClient | import("@langfuse/client").TextPromptClient
  >;
}

/** Text form of a prompt body for linting, variable extraction and diffs. */
export function promptBodyText(prompt: { prompt: unknown }, pretty = false): string {
  return typeof prompt.prompt === "string"
    ? prompt.prompt
    : JSON.stringify(prompt.prompt, null, pretty ? 2 : undefined);
}
