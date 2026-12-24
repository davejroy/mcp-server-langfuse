/**
 * Multi-project Langfuse client registry and v4/v2-v3 REST API adapter with
 * automatic fallback to legacy SDK v1 endpoints for self-hosted Langfuse v3.
 */

import { Langfuse } from "langfuse";
import type { LangfuseProjectProfile, ServerConfig } from "./config.js";
import { boundedFetch } from "./guardrails.js";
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
 * The Langfuse JS SDK v3 throws the raw fetch `Response` on non-2xx replies,
 * which stringifies to `[object Response]`; this reads its status and body.
 */
export async function describeError(error: unknown): Promise<string> {
  if (isResponseLike(error)) {
    const body = await safeText(error as Response);
    return `HTTP ${error.status}${error.statusText ? ` ${error.statusText}` : ""}${error.url ? ` (${stripQuery(error.url)})` : ""}${body ? `: ${body.slice(0, 300)}` : ""}`;
  }
  if (error instanceof Error) return error.message;
  return String(error ?? "Unknown error");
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

/**
 * Routes the Langfuse SDK's public-API HTTP client through {@link boundedFetch}
 * so every SDK call gets the upstream timeout, tool-call cancellation, and the
 * response-size cap. The SDK keeps `customFetch` as an instance field.
 */
export function hardenSdkClient(client: Langfuse): void {
  const bounded = ((input: string | URL | Request, init?: RequestInit) =>
    boundedFetch(input, init)) as typeof fetch;
  const api = client.api as unknown as { customFetch?: typeof fetch };
  if (api && typeof api === "object") {
    api.customFetch = bounded;
  }
  // The SDK core (getPrompt, ingestion flush) calls `this.fetch(url, opts)`.
  (client as unknown as { fetch: typeof fetch }).fetch = bounded;
}

export interface ProjectContext {
  name: string;
  profile: LangfuseProjectProfile;
  client: Langfuse;
  breaker: CircuitBreaker;
}

/**
 * Manages one or more named Langfuse project profiles and wraps API calls with
 * a per-project circuit breaker plus optional Langfuse v4 v2/v3 REST endpoints.
 */
export class LangfuseProjectRegistry {
  private readonly projects = new Map<string, ProjectContext>();
  public readonly defaultProjectName: string;
  /** Upper bound on pages followed by one cursor-paginated read. */
  public readonly maxPages: number;
  /** Upper bound on rows collected by one paginated read. */
  public readonly maxRows: number;

  constructor(private readonly config: ServerConfig) {
    this.defaultProjectName = config.defaultProject;
    this.maxPages = config.maxPages ?? 50;
    this.maxRows = config.maxRows ?? 5000;
    for (const [name, profile] of Object.entries(config.projects)) {
      const client = new Langfuse({
        publicKey: profile.publicKey,
        secretKey: profile.secretKey,
        baseUrl: profile.baseUrl,
        // Bounds prompt fetches made by the SDK core (getPrompt).
        requestTimeout: config.upstreamTimeoutMs ?? 30_000,
      });
      hardenSdkClient(client);
      this.projects.set(name, {
        name,
        profile,
        client,
        breaker: new CircuitBreaker(
          config.circuitBreakerThreshold,
          config.circuitBreakerCooldownMs
        ),
      });
    }
  }

  /**
   * Lists configured project profile names and base URLs (never exposes secrets).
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

  /** True when at least one project circuit breaker is OPEN (readiness). */
  anyCircuitOpen(): boolean {
    return Array.from(this.projects.values()).some(
      (ctx) => ctx.breaker.getState() === "OPEN"
    );
  }

  /**
   * Resolves a named project profile (or the default profile when omitted).
   */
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
   * Executes a Langfuse REST GET against a Langfuse v4 read endpoint
   * (`/api/public/v2/observations`, `/api/public/v2/metrics`,
   * `/api/public/v3/scores`, `/api/public/experiments`, ...).
   *
   * Version modes:
   * - `v1`:   skip the v4 endpoint and call `fallbackFn` (legacy SDK v1 API).
   * - `v4`:   call the v4 endpoint only; never fall back.
   * - `auto`: call the v4 endpoint; fall back to `fallbackFn` when the server
   *           answers 404/405/501 (endpoint unknown, i.e. Langfuse v3) or the
   *           request fails at the network level. Other HTTP errors (400, 401,
   *           500, ...) are surfaced as-is so they are not masked by a v1 404.
   *
   * When the fallback itself fails, the thrown error carries both the v4 and
   * the v1 failure so callers never see an opaque `[object Response]`.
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

      const authHeader = `Basic ${Buffer.from(
        `${ctx.profile.publicKey}:${ctx.profile.secretKey}`
      ).toString("base64")}`;

      let res: Response;
      try {
        res = await boundedFetch(
          `${ctx.profile.baseUrl.replace(/\/+$/, "")}${pathWithQuery}`,
          {
            headers: {
              Authorization: authHeader,
              Accept: "application/json",
            },
          }
        );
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

  /**
   * Plain authenticated GET against a legacy (Langfuse v3) public endpoint
   * that the SDK no longer wraps (e.g. `/api/public/metrics/daily`). Used only
   * inside fallbacks, which already run within the project circuit breaker.
   */
  async legacyGet<T>(
    ctx: ProjectContext,
    path: string,
    query: Record<string, string | number | string[] | undefined>
  ): Promise<T> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) v.forEach((item) => q.append(k, item));
      else q.set(k, String(v));
    }
    const qs = q.toString();
    const pathWithQuery = `${path}${qs ? `?${qs}` : ""}`;
    const res = await boundedFetch(
      `${ctx.profile.baseUrl.replace(/\/+$/, "")}${pathWithQuery}`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(
            `${ctx.profile.publicKey}:${ctx.profile.secretKey}`
          ).toString("base64")}`,
          Accept: "application/json",
        },
      }
    );
    if (!res.ok) {
      throw new LangfuseHttpError(pathWithQuery, res.status, await safeText(res));
    }
    return (await res.json()) as T;
  }

  /**
   * Backwards-compatible alias for {@link fetchWithFallback} with the `v2` label.
   */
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

  /**
   * Flushes and shuts down all Langfuse SDK clients cleanly.
   */
  async shutdownAll(): Promise<void> {
    await Promise.all(
      Array.from(this.projects.values()).map((ctx) =>
        ctx.client.shutdownAsync()
      )
    );
  }
}
