/**
 * Runtime configuration loader and validator for the Langfuse MCP server.
 *
 * Centralizes all environment variable parsing so both stdio and Streamable HTTP
 * transports fail fast with actionable diagnostics when required credentials
 * are missing or malformed.
 */

export type McpTransportMode = "stdio" | "http";

export interface ServerConfig {
  /** Langfuse public API key (pk-lf-...). */
  langfusePublicKey: string;
  /** Langfuse secret API key (sk-lf-...). */
  langfuseSecretKey: string;
  /** Base URL of the Langfuse Cloud or self-hosted deployment. */
  langfuseBaseUrl: string;
  /** Optional public URL of the self-hosted Langfuse AI Gateway (e.g. https://gateway.example.com). */
  aiGatewayPublicUrl?: string;
  /** Optional Langfuse AI Gateway API key for model discovery & health checks. */
  aiGatewayKey?: string;
  /** Default prompt label used when none is specified by the caller. */
  defaultPromptLabel: string;
  /** Client-side prompt cache TTL in seconds (Langfuse recommends > 0). */
  promptCacheTtlSeconds: number;
  /** Maximum concurrent Langfuse API calls during prompt listing. */
  maxConcurrency: number;
  /** Transport mode: "stdio" for local clients or "http" for Streamable HTTP. */
  transport: McpTransportMode;
  /** Bind host when running in Streamable HTTP mode. */
  httpHost: string;
  /** Bind port when running in Streamable HTTP mode. */
  httpPort: number;
  /** HTTP route path for the MCP endpoint (default: /mcp). */
  httpPath: string;
  /** Optional static Bearer token required on HTTP requests. */
  authToken?: string;
}

/**
 * Parses a positive integer environment variable with a safe fallback.
 */
function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `Invalid environment variable ${name}="${raw}": expected a non-negative integer.`
    );
  }
  return parsed;
}

/**
 * Loads and validates server configuration from process.env (or a custom env map).
 *
 * @throws Error if required Langfuse credentials or transport settings are invalid.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env
): ServerConfig {
  const langfusePublicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const langfuseSecretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const langfuseBaseUrl = (
    env.LANGFUSE_BASEURL ??
    env.LANGFUSE_HOST ??
    "https://cloud.langfuse.com"
  )
    .trim()
    .replace(/\/+$/, "");

  const missing: string[] = [];
  if (!langfusePublicKey) missing.push("LANGFUSE_PUBLIC_KEY");
  if (!langfuseSecretKey) missing.push("LANGFUSE_SECRET_KEY");

  if (missing.length > 0) {
    throw new Error(
      `Missing required Langfuse environment variable(s): ${missing.join(", ")}. ` +
        `Set them in your MCP client config or .env file.`
    );
  }

  try {
    new URL(langfuseBaseUrl);
  } catch {
    throw new Error(
      `Invalid LANGFUSE_BASEURL "${langfuseBaseUrl}": must be a valid http(s) URL.`
    );
  }

  const rawGatewayUrl = (
    env.LANGFUSE_AI_GATEWAY_PUBLIC_URL ?? env.LANGFUSE_GATEWAY_HOST
  )
    ?.trim()
    .replace(/\/+$/, "");

  if (rawGatewayUrl) {
    try {
      new URL(rawGatewayUrl);
    } catch {
      throw new Error(
        `Invalid LANGFUSE_AI_GATEWAY_PUBLIC_URL "${rawGatewayUrl}": must be a valid http(s) URL.`
      );
    }
  }

  const rawTransport = (env.MCP_TRANSPORT ?? "stdio").trim().toLowerCase();
  if (rawTransport !== "stdio" && rawTransport !== "http") {
    throw new Error(
      `Invalid MCP_TRANSPORT "${rawTransport}": must be "stdio" or "http".`
    );
  }

  const httpPort = parsePositiveInt(env.MCP_HTTP_PORT, 3080, "MCP_HTTP_PORT");
  const rawPath = (env.MCP_HTTP_PATH ?? "/mcp").trim();
  const httpPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

  return {
    langfusePublicKey: langfusePublicKey!,
    langfuseSecretKey: langfuseSecretKey!,
    langfuseBaseUrl,
    aiGatewayPublicUrl: rawGatewayUrl || undefined,
    aiGatewayKey: env.LANGFUSE_GATEWAY_KEY?.trim() || undefined,
    defaultPromptLabel: (env.LANGFUSE_DEFAULT_LABEL ?? "production").trim(),
    promptCacheTtlSeconds: parsePositiveInt(
      env.LANGFUSE_CACHE_TTL_SECONDS,
      60,
      "LANGFUSE_CACHE_TTL_SECONDS"
    ),
    maxConcurrency: Math.max(
      1,
      parsePositiveInt(env.LANGFUSE_MAX_CONCURRENCY, 5, "LANGFUSE_MAX_CONCURRENCY")
    ),
    transport: rawTransport,
    httpHost: (env.MCP_HTTP_HOST ?? "127.0.0.1").trim(),
    httpPort,
    httpPath,
    authToken: env.MCP_AUTH_TOKEN?.trim() || undefined,
  };
}
