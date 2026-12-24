/**
 * Multi-project Langfuse registry: circuit breaking, the prompt cache, and v4
 * read endpoints with automatic fallback to the legacy v1 endpoints on
 * self-hosted Langfuse v3. HTTP lives in langfuse-api.ts.
 */

import { ChatPromptClient, TextPromptClient } from "@langfuse/client";
import type { LangfuseProjectProfile, ServerConfig } from "./config.js";
import {
  apiUrl,
  basicAuth,
  LangfuseApi,
  LangfuseHttpError,
  safeText,
  stripQuery,
} from "./langfuse-api.js";
import { boundedFetch } from "./guardrails.js";
import { CircuitBreaker } from "./resilience.js";

export { LangfuseHttpError } from "./langfuse-api.js";

/** Which read API generation served a response. */
export type ReadApiVersion = "v2" | "v3" | "experiments" | "v1-fallback";

/** HTTP statuses that mean "this endpoint does not exist on this server". */
const FALLBACK_STATUSES = new Set([404, 405, 501]);

/**
 * Turns anything thrown by a Langfuse call into a readable message, including
 * a raw fetch `Response` (which would stringify to `[object Response]`).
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

export type PromptClient = ChatPromptClient | TextPromptClient;

export interface PromptQuery {
  version?: number;
  /** Ignored when `version` is set. */
  label?: string;
  /** 0 bypasses the cache. */
  cacheTtlSeconds?: number;
}

/**
 * Per-project prompt cache with a TTL and a hard entry cap (oldest evicted
 * first). Writes through this server invalidate the prompt they touch, so a
 * promoted label is visible at once.
 */
export class PromptStore {
  static readonly MAX_ENTRIES = 500;
  private readonly cache = new Map<
    string,
    { name: string; prompt: PromptClient; expiresAtMs: number }
  >();
  /** Bumped by invalidate(), so a read already in flight cannot re-cache old data. */
  private generation = 0;

  constructor(private readonly api: Pick<LangfuseApi, "promptsGet">) {}

  get size(): number {
    return this.cache.size;
  }

  async get(name: string, query: PromptQuery = {}): Promise<PromptClient> {
    const label = query.version !== undefined ? undefined : query.label || undefined;
    const ttlMs = (query.cacheTtlSeconds ?? 60) * 1000;
    const key = JSON.stringify([name, query.version ?? null, label ?? null]);
    const hit = this.cache.get(key);
    if (hit && ttlMs > 0 && hit.expiresAtMs > Date.now()) return hit.prompt;

    const generation = this.generation;
    const data = await this.api.promptsGet(name, { version: query.version, label });
    const prompt = data.type === "chat" ? new ChatPromptClient(data) : new TextPromptClient(data);
    if (ttlMs > 0 && generation === this.generation) {
      this.cache.delete(key);
      if (this.cache.size >= PromptStore.MAX_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, { name, prompt, expiresAtMs: Date.now() + ttlMs });
    }
    return prompt;
  }

  invalidate(name: string): void {
    this.generation += 1;
    for (const [key, entry] of this.cache) {
      if (entry.name === name) this.cache.delete(key);
    }
  }
}

/** Text form of a prompt body for linting, variable extraction and diffs. */
export function promptBodyText(prompt: { prompt: unknown }, pretty = false): string {
  return typeof prompt.prompt === "string"
    ? prompt.prompt
    : JSON.stringify(prompt.prompt, null, pretty ? 2 : undefined);
}

/**
 * Compiles a chat prompt to role/content messages. Placeholders that were not
 * filled have no role and are dropped; non-string content is serialized.
 */
export function compileChat(
  prompt: ChatPromptClient,
  variables: Record<string, string>
): Array<{ role: string; content: string }> {
  return (prompt.compile(variables) as Array<{ role?: unknown; content?: unknown }>).flatMap((m) =>
    typeof m.role === "string" && m.content !== undefined
      ? [{ role: m.role, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }]
      : []
  );
}

export interface ProjectContext {
  name: string;
  profile: LangfuseProjectProfile;
  api: LangfuseApi;
  prompts: PromptStore;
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
      const api = new LangfuseApi(profile);
      this.projects.set(name, {
        name,
        profile,
        api,
        prompts: new PromptStore(api),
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

      let res: Response;
      try {
        res = await boundedFetch(apiUrl(ctx.profile, pathWithQuery), {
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
}
