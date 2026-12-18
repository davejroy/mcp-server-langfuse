/**
 * Runtime configuration loader and validator for the Langfuse MCP server.
 *
 * Centralizes environment variable parsing for single- or multi-project
 * Langfuse deployments, read-only/allowlist safety controls, OAuth 2.1 / Bearer
 * auth, rate limiting, circuit breaking, and OpenTelemetry self-tracing.
 */

export type McpTransportMode = "stdio" | "http";
export type LangfuseApiVersionMode = "auto" | "v4" | "v1";

export interface LangfuseProjectProfile {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
}

export interface ServerConfig {
  /** Primary Langfuse public API key (pk-lf-...). */
  langfusePublicKey: string;
  /** Primary Langfuse secret API key (sk-lf-...). */
  langfuseSecretKey: string;
  /** Primary base URL of the Langfuse Cloud or self-hosted deployment. */
  langfuseBaseUrl: string;
  /** Named Langfuse project profiles (always includes defaultProject). */
  projects: Record<string, LangfuseProjectProfile>;
  /** Name of the default Langfuse project profile. */
  defaultProject: string;
  /** API read version preference: auto (v2/v3 with v1 fallback), v4, or v1. */
  apiVersion: LangfuseApiVersionMode;
  /** Optional public URL of the self-hosted Langfuse AI Gateway. */
  aiGatewayPublicUrl?: string;
  /** Optional Langfuse AI Gateway API key for model discovery & experiments. */
  aiGatewayKey?: string;
  /** Default prompt label used when none is specified by the caller. */
  defaultPromptLabel: string;
  /** Client-side prompt cache TTL in seconds (Langfuse recommends > 0). */
  promptCacheTtlSeconds: number;
  /** Maximum concurrent Langfuse API calls during prompt listing/experiments. */
  maxConcurrency: number;
  /** When true, hides all write/mutation tools from MCP clients. */
  readOnly: boolean;
  /** Optional allowlist of tool names to expose (comma-separated env var). */
  enabledTools?: Set<string>;
  /** When true, exports MCP tool spans via OTLP with x-langfuse-ingestion-version: 4. */
  selfTrace: boolean;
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
  /** Optional OAuth 2.1 Authorization Server issuer URL (enables RFC 9728 metadata). */
  oauthIssuer?: string;
  /** Optional OAuth 2.1 JWKS URI for native cryptographic JWT signature verification. */
  oauthJwksUri?: string;
  /** Optional OAuth 2.1 expected audience. */
  oauthAudience?: string;
  /** Optional JSONL file path for SHA-512 hash-chained governance audit logs (legacy SHA-384 chains are resumed via an alg-transition entry). */
  auditLogPath?: string;
  /** Optional webhook URL (e.g. SIEM/Wazuh) for streaming governance audit entries. */
  auditWebhookUrl?: string;
  /** Optional public HTTPS origin for RFC 9728 protected resource metadata. */
  publicUrl?: string;
  /** Must be true ONLY when an upstream reverse proxy verifies JWT signatures. */
  trustProxyJwt: boolean;
  /** Optional explicit CORS origin (no wildcard '*' emitted by default). */
  corsOrigin?: string;
  /** Allowed Host header values for DNS-rebinding protection (empty disables the check). */
  allowedHosts: string[];
  /** Allowed Origin header values for DNS-rebinding protection (empty disables the check). */
  allowedOrigins: string[];
  /** Must be true to serve Streamable HTTP on a non-loopback host with no Bearer token or OAuth issuer. */
  allowUnauthenticatedHttp: boolean;
  /** When false (default), blocks creating/promoting prompts directly to 'production'. */
  allowProductionWrites: boolean;
  /** When true (default), redacts common secrets from tool outputs and errors. */
  redactSecrets: boolean;
  /** Maximum response size in characters before truncation (OWASP LLM10). */
  maxResponseChars: number;
  /** Per-client HTTP rate limit in requests per minute. */
  rateLimitRpm: number;
  /** Consecutive Langfuse API failures before opening the circuit breaker. */
  circuitBreakerThreshold: number;
  /** Cooldown window in milliseconds before half-opening the circuit breaker. */
  circuitBreakerCooldownMs: number;
  /** Toolsets to expose (MCP_TOOLSETS, default all). */
  toolsets: Set<Toolset>;
  /** Timeout for every outbound HTTP request in milliseconds. */
  httpTimeoutMs: number;
  /** Hosts this server may call: derived from its own config plus MCP_OUTBOUND_ALLOWED_HOSTS. */
  outboundAllowedHosts: string[];
  /** Reverse-proxy addresses whose X-Forwarded-For header is trusted (exact IPs). */
  trustedProxies: string[];
  /** JWT algorithms accepted from the OAuth issuer's JWKS. */
  oauthAllowedAlgs: string[];
  /** When true (default), OAuth tokens must carry mcp:read or mcp:write scope. */
  oauthRequireScopes: boolean;
  /** Idle timeout for Streamable HTTP sessions in milliseconds. */
  httpSessionIdleMs: number;
  /** Maximum concurrent Streamable HTTP sessions. */
  httpMaxSessions: number;
  /** Include structuredContent alongside the text block in tool results. */
  structuredOutput: boolean;
}

/** Tool groups that can be switched on with MCP_TOOLSETS. */
export const TOOLSETS = [
  "platform",
  "prompts",
  "skills",
  "observability",
  "evaluation",
  "datasets",
  "governance",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

/** JWT algorithms supported by the native JWKS verifier. */
export const SUPPORTED_JWT_ALGS = ["RS256", "RS384", "RS512", "ES256", "ES384", "ES512"] as const;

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

function parseBoolean(raw: string | undefined, fallback = false): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function parseToolsets(raw: string | undefined): Set<Toolset> {
  const list = parseCsvList(raw).map((t) => t.toLowerCase());
  if (list.length === 0 || list.includes("all")) return new Set(TOOLSETS);
  const unknown = list.filter((t) => !(TOOLSETS as readonly string[]).includes(t));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid MCP_TOOLSETS entr${unknown.length > 1 ? "ies" : "y"} ${unknown.join(", ")}: expected any of ${TOOLSETS.join(", ")} or "all".`
    );
  }
  return new Set(list as Toolset[]);
}

function parseAllowedAlgs(raw: string | undefined): string[] {
  const list = parseCsvList(raw).map((a) => a.toUpperCase());
  if (list.length === 0) return [...SUPPORTED_JWT_ALGS];
  const unknown = list.filter((a) => !(SUPPORTED_JWT_ALGS as readonly string[]).includes(a));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid MCP_OAUTH_ALLOWED_ALGS: ${unknown.join(", ")} not supported (use ${SUPPORTED_JWT_ALGS.join(", ")}).`
    );
  }
  return list;
}

/** True for 127.0.0.0/8, ::1, and "localhost" bind addresses. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || h.startsWith("127.");
}

function validateUrl(url: string, name: string): string {
  const cleaned = url.trim().replace(/\/+$/, "");
  try {
    new URL(cleaned);
  } catch {
    throw new Error(`Invalid ${name} "${cleaned}": must be a valid http(s) URL.`);
  }
  return cleaned;
}

/**
 * Loads and validates server configuration from process.env (or a custom env map).
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env
): ServerConfig {
  const langfusePublicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const langfuseSecretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const langfuseBaseUrl = validateUrl(
    env.LANGFUSE_BASEURL ?? env.LANGFUSE_HOST ?? "https://cloud.langfuse.com",
    "LANGFUSE_BASEURL"
  );

  const projects: Record<string, LangfuseProjectProfile> = {};
  if (env.LANGFUSE_PROJECTS_JSON?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.LANGFUSE_PROJECTS_JSON);
    } catch {
      throw new Error("Invalid LANGFUSE_PROJECTS_JSON: must be valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        "Invalid LANGFUSE_PROJECTS_JSON: expected an object mapping profile names to {publicKey, secretKey, baseUrl}."
      );
    }
    for (const [name, rawProfile] of Object.entries(
      parsed as Record<string, Record<string, unknown>>
    )) {
      const pk = typeof rawProfile?.publicKey === "string" ? rawProfile.publicKey.trim() : "";
      const sk = typeof rawProfile?.secretKey === "string" ? rawProfile.secretKey.trim() : "";
      const bu = typeof rawProfile?.baseUrl === "string" ? rawProfile.baseUrl.trim() : langfuseBaseUrl;
      if (!pk || !sk) {
        throw new Error(
          `Invalid LANGFUSE_PROJECTS_JSON profile "${name}": publicKey and secretKey are required.`
        );
      }
      projects[name] = {
        publicKey: pk,
        secretKey: sk,
        baseUrl: validateUrl(bu, `LANGFUSE_PROJECTS_JSON.${name}.baseUrl`),
      };
    }
  }

  const defaultProject = (env.LANGFUSE_DEFAULT_PROJECT ?? "default").trim();
  if (langfusePublicKey && langfuseSecretKey) {
    projects[defaultProject] = projects[defaultProject] ?? {
      publicKey: langfusePublicKey,
      secretKey: langfuseSecretKey,
      baseUrl: langfuseBaseUrl,
    };
  }

  if (Object.keys(projects).length === 0) {
    const missing: string[] = [];
    if (!langfusePublicKey) missing.push("LANGFUSE_PUBLIC_KEY");
    if (!langfuseSecretKey) missing.push("LANGFUSE_SECRET_KEY");
    throw new Error(
      `Missing required Langfuse environment variable(s): ${missing.join(", ")}. ` +
        `Set them in your MCP client config or .env file.`
    );
  }

  const primaryProfile =
    projects[defaultProject] ?? Object.values(projects)[0];
  const resolvedDefaultProject = projects[defaultProject]
    ? defaultProject
    : Object.keys(projects)[0];

  const rawGatewayUrl = (
    env.LANGFUSE_AI_GATEWAY_PUBLIC_URL ?? env.LANGFUSE_GATEWAY_HOST
  )?.trim();
  const aiGatewayPublicUrl = rawGatewayUrl
    ? validateUrl(rawGatewayUrl, "LANGFUSE_AI_GATEWAY_PUBLIC_URL")
    : undefined;

  const rawApiVersion = (env.LANGFUSE_API_VERSION ?? "auto")
    .trim()
    .toLowerCase();
  if (rawApiVersion !== "auto" && rawApiVersion !== "v4" && rawApiVersion !== "v1") {
    throw new Error(
      `Invalid LANGFUSE_API_VERSION "${rawApiVersion}": must be "auto", "v4", or "v1".`
    );
  }

  const rawTransport = (env.MCP_TRANSPORT ?? "stdio").trim().toLowerCase();
  if (rawTransport !== "stdio" && rawTransport !== "http") {
    throw new Error(
      `Invalid MCP_TRANSPORT "${rawTransport}": must be "stdio" or "http".`
    );
  }

  const enabledToolsRaw = env.MCP_ENABLED_TOOLS?.trim();
  const enabledTools = enabledToolsRaw
    ? new Set(
        enabledToolsRaw
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      )
    : undefined;

  const rawPath = (env.MCP_HTTP_PATH ?? "/mcp").trim();
  const httpPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  const httpHost = (env.MCP_HTTP_HOST ?? "127.0.0.1").trim();
  const httpPort = parsePositiveInt(env.MCP_HTTP_PORT, 3080, "MCP_HTTP_PORT");
  const publicUrl = env.MCP_PUBLIC_URL?.trim()
    ? validateUrl(env.MCP_PUBLIC_URL, "MCP_PUBLIC_URL")
    : undefined;
  const corsOrigin = env.MCP_CORS_ORIGIN?.trim() || undefined;

  // DNS-rebinding protection: explicit allowlist wins; otherwise derive a safe default.
  let allowedHosts = parseCsvList(env.MCP_ALLOWED_HOSTS);
  if (allowedHosts.length === 0) {
    if (isLoopbackHost(httpHost)) {
      allowedHosts = [`127.0.0.1:${httpPort}`, `localhost:${httpPort}`, `[::1]:${httpPort}`];
    } else if (publicUrl) {
      allowedHosts = [new URL(publicUrl).host];
    }
  }
  const allowedOrigins = parseCsvList(env.MCP_ALLOWED_ORIGINS);
  if (allowedOrigins.length === 0 && corsOrigin && corsOrigin !== "*") {
    allowedOrigins.push(corsOrigin);
  }

  const config: ServerConfig = {
    langfusePublicKey: primaryProfile.publicKey,
    langfuseSecretKey: primaryProfile.secretKey,
    langfuseBaseUrl: primaryProfile.baseUrl,
    projects,
    defaultProject: resolvedDefaultProject,
    apiVersion: rawApiVersion,
    aiGatewayPublicUrl,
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
    readOnly: parseBoolean(env.MCP_READ_ONLY, false),
    enabledTools,
    selfTrace: parseBoolean(env.MCP_SELF_TRACE, false),
    transport: rawTransport,
    httpHost,
    httpPort,
    httpPath,
    authToken: env.MCP_AUTH_TOKEN?.trim() || undefined,
    oauthIssuer: env.MCP_OAUTH_ISSUER?.trim()
      ? validateUrl(env.MCP_OAUTH_ISSUER, "MCP_OAUTH_ISSUER")
      : undefined,
    oauthJwksUri: env.MCP_OAUTH_JWKS_URI?.trim()
      ? validateUrl(env.MCP_OAUTH_JWKS_URI, "MCP_OAUTH_JWKS_URI")
      : undefined,
    oauthAudience: env.MCP_OAUTH_AUDIENCE?.trim() || undefined,
    auditLogPath: env.MCP_AUDIT_LOG_PATH?.trim() || undefined,
    auditWebhookUrl: env.MCP_AUDIT_WEBHOOK_URL?.trim()
      ? validateUrl(env.MCP_AUDIT_WEBHOOK_URL, "MCP_AUDIT_WEBHOOK_URL")
      : undefined,
    publicUrl,
    trustProxyJwt: parseBoolean(env.MCP_TRUST_PROXY_JWT, false),
    corsOrigin,
    allowedHosts,
    allowedOrigins,
    allowUnauthenticatedHttp: parseBoolean(env.MCP_ALLOW_UNAUTHENTICATED_HTTP, false),
    allowProductionWrites: parseBoolean(env.MCP_ALLOW_PRODUCTION_WRITES, false),
    redactSecrets: parseBoolean(env.MCP_REDACT_SECRETS, true),
    maxResponseChars: Math.max(
      4000,
      parsePositiveInt(env.MCP_MAX_RESPONSE_CHARS, 64_000, "MCP_MAX_RESPONSE_CHARS")
    ),
    rateLimitRpm: Math.max(
      1,
      parsePositiveInt(env.MCP_RATE_LIMIT_RPM, 120, "MCP_RATE_LIMIT_RPM")
    ),
    circuitBreakerThreshold: Math.max(
      1,
      parsePositiveInt(
        env.MCP_CIRCUIT_BREAKER_THRESHOLD,
        5,
        "MCP_CIRCUIT_BREAKER_THRESHOLD"
      )
    ),
    circuitBreakerCooldownMs: Math.max(
      1000,
      parsePositiveInt(
        env.MCP_CIRCUIT_BREAKER_COOLDOWN_MS,
        30_000,
        "MCP_CIRCUIT_BREAKER_COOLDOWN_MS"
      )
    ),
    toolsets: parseToolsets(env.MCP_TOOLSETS),
    httpTimeoutMs: Math.max(
      1000,
      parsePositiveInt(env.MCP_HTTP_TIMEOUT_MS, 15_000, "MCP_HTTP_TIMEOUT_MS")
    ),
    outboundAllowedHosts: [],
    trustedProxies: parseCsvList(env.MCP_TRUSTED_PROXIES),
    oauthAllowedAlgs: parseAllowedAlgs(env.MCP_OAUTH_ALLOWED_ALGS),
    oauthRequireScopes: parseBoolean(env.MCP_OAUTH_REQUIRE_SCOPES, true),
    httpSessionIdleMs: Math.max(
      60_000,
      parsePositiveInt(env.MCP_HTTP_SESSION_IDLE_MS, 30 * 60_000, "MCP_HTTP_SESSION_IDLE_MS")
    ),
    httpMaxSessions: Math.max(
      1,
      parsePositiveInt(env.MCP_HTTP_MAX_SESSIONS, 100, "MCP_HTTP_MAX_SESSIONS")
    ),
    structuredOutput: parseBoolean(env.MCP_STRUCTURED_OUTPUT, true),
  };

  config.outboundAllowedHosts = [
    ...Object.values(projects).map((p) => p.baseUrl),
    ...(aiGatewayPublicUrl ? [aiGatewayPublicUrl] : []),
    ...(config.oauthJwksUri ? [config.oauthJwksUri] : []),
    ...(config.auditWebhookUrl ? [config.auditWebhookUrl] : []),
    ...parseCsvList(env.MCP_OUTBOUND_ALLOWED_HOSTS),
  ];

  // OAuth tokens must be bound to this server: require an audience.
  if (config.oauthIssuer && !config.oauthAudience) {
    if (config.publicUrl) {
      config.oauthAudience = `${config.publicUrl}${config.httpPath}`;
    } else {
      throw new Error(
        "MCP_OAUTH_ISSUER is set but no audience is known. Set MCP_OAUTH_AUDIENCE " +
          "(the resource identifier your issuer puts in 'aud') or MCP_PUBLIC_URL."
      );
    }
  }
  if (config.oauthIssuer && !config.oauthJwksUri && !config.trustProxyJwt) {
    throw new Error(
      "MCP_OAUTH_ISSUER is set without MCP_OAUTH_JWKS_URI. Set the JWKS URI so token " +
        "signatures are verified, or set MCP_TRUST_PROXY_JWT=true only behind a proxy that verifies them."
    );
  }

  // Fail closed: never expose an unauthenticated MCP endpoint beyond loopback by accident.
  if (
    config.transport === "http" &&
    !config.authToken &&
    !config.oauthIssuer &&
    !isLoopbackHost(config.httpHost) &&
    !config.allowUnauthenticatedHttp
  ) {
    throw new Error(
      `Refusing to start Streamable HTTP on ${config.httpHost}:${config.httpPort} without authentication. ` +
        "Set MCP_AUTH_TOKEN (e.g. openssl rand -hex 32) or MCP_OAUTH_ISSUER, bind to 127.0.0.1, " +
        "or set MCP_ALLOW_UNAUTHENTICATED_HTTP=true only on a trusted private network."
    );
  }

  return config;
}
