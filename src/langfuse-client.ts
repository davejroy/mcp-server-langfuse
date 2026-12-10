/**
 * Multi-project Langfuse client registry and v4/v2-v3 REST API adapter with
 * automatic fallback to legacy SDK v1 endpoints for self-hosted Langfuse v3.
 */

import { Langfuse } from "langfuse";
import type { LangfuseProjectProfile, ServerConfig } from "./config.js";
import { CircuitBreaker } from "./resilience.js";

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

  constructor(private readonly config: ServerConfig) {
    this.defaultProjectName = config.defaultProject;
    for (const [name, profile] of Object.entries(config.projects)) {
      this.projects.set(name, {
        name,
        profile,
        client: new Langfuse({
          publicKey: profile.publicKey,
          secretKey: profile.secretKey,
          baseUrl: profile.baseUrl,
        }),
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
   * Executes a Langfuse REST GET against a v4 high-performance endpoint
   * (e.g. `/api/public/v2/observations` or `/api/public/v2/metrics`), falling
   * back automatically to `fallbackFn` if the server returns 404/405 (Langfuse v3).
   */
  async fetchV2WithFallback<T>(
    ctx: ProjectContext,
    pathWithQuery: string,
    fallbackFn: () => Promise<T>
  ): Promise<{ apiVersion: "v2" | "v1-fallback"; data: T }> {
    return ctx.breaker.execute(async () => {
      if (this.config.apiVersion === "v1") {
        return { apiVersion: "v1-fallback", data: await fallbackFn() };
      }

      const authHeader = `Basic ${Buffer.from(
        `${ctx.profile.publicKey}:${ctx.profile.secretKey}`
      ).toString("base64")}`;

      try {
        const res = await fetch(
          `${ctx.profile.baseUrl.replace(/\/+$/, "")}${pathWithQuery}`,
          {
            headers: {
              Authorization: authHeader,
              Accept: "application/json",
            },
          }
        );

        if (res.status === 404 || res.status === 405 || res.status === 501) {
          return { apiVersion: "v1-fallback", data: await fallbackFn() };
        }
        if (!res.ok) {
          throw new Error(`Langfuse API ${pathWithQuery} failed (${res.status}): ${await res.text()}`);
        }
        return { apiVersion: "v2", data: (await res.json()) as T };
      } catch (err) {
        if (this.config.apiVersion === "auto") {
          return { apiVersion: "v1-fallback", data: await fallbackFn() };
        }
        throw err;
      }
    });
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
