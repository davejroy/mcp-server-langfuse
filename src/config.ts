/**
 * Runtime configuration loader and validator for the Langfuse MCP server.
 *
 * Centralizes environment variable parsing for single- or multi-project
 * Langfuse deployments, read-only/allowlist safety controls, OAuth 2.1 / Bearer
 * auth, rate limiting, circuit breaking, and OpenTelemetry self-tracing.
 */

import { trimSlashes } from "./url.js";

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

  // --- v2.3 crash / resource guardrails -----------------------------------
  /** Hard execution budget per MCP tool call (ms). */
  toolTimeoutMs: number;
  /** Timeout for each upstream HTTP request to Langfuse / the AI Gateway (ms). */
  upstreamTimeoutMs: number;
  /** Maximum upstream response body size before it is discarded (bytes). */
  maxUpstreamResponseBytes: number;
  /** Maximum pages followed by a single cursor-paginated read. */
  maxPages: number;
  /** Maximum rows collected by a single paginated read. */
  maxRows: number;
  /** Maximum HTTP request body size (bytes). */
  httpMaxBodyBytes: number;
  /** Node http.Server headersTimeout (ms). */
  httpHeadersTimeoutMs: number;
  /** Node http.Server requestTimeout (ms): time to receive the whole request. */
  httpRequestTimeoutMs: number;
  /** Node http.Server keepAliveTimeout (ms). */
  httpKeepAliveTimeoutMs: number;
  /** Maximum concurrently processed MCP HTTP requests (503 beyond). */
  httpMaxInflight: number;
  /** "stateless" (default; new server per request) or "stateful" (Mcp-Session-Id). */
  httpSessionMode: "stateless" | "stateful";
  /** Maximum concurrent MCP sessions in stateful mode. */
  httpMaxSessions: number;
  /** Idle time after which a stateful session is evicted (ms). */
  httpSessionIdleMs: number;
  /** Allowed Host header values (DNS-rebinding protection). Empty = default policy. */
  allowedHosts: string[];
  /** Allowed Origin header values. Requests with any other Origin are rejected. */
  allowedOrigins: string[];
  /** Escape hatch: allow HTTP mode without any auth (MCP_ALLOW_UNAUTHENTICATED). */
  allowUnauthenticated: boolean;
  /** Honour X-Forwarded-For (only behind a proxy that overwrites it). */
  trustProxy: boolean;
  /** Secret for out-of-band HMAC-SHA-512 approval tokens (MCP_APPROVAL_SECRET). */
  approvalSecret?: string;
  /** Key for HMAC-SHA-512 audit-entry MACs and webhook signatures. */
  auditHmacKey?: string;
  /** Labels guarded by MCP_ALLOW_PRODUCTION_WRITES (lower-case). */
  protectedLabels: string[];
  /** Max concurrent outbound upstream requests (process-wide). */
  maxUpstreamConcurrency: number;
  /** Wrap Langfuse-sourced tool output in untrusted-data delimiters. */
  markUntrusted: boolean;
  /** When true, write tools require a single-use HITL approval token. */
  requireWriteApproval: boolean;
  /** Graceful shutdown deadline before a forced exit (ms). */
  shutdownTimeoutMs: number;

  // --- v3.0 ---------------------------------------------------------------
  /** Tool groups to expose (MCP_TOOLSETS, default all). */
  toolsets: Set<Toolset>;
  /** Return structuredContent beside the text block in tool results. */
  structuredOutput: boolean;
  /** "auto": in-chat prompt or out-of-band token. "token": token only. */
  approvalMode: "auto" | "token";
  /** Hosts this server may call: its own config plus MCP_OUTBOUND_ALLOWED_HOSTS. */
  outboundAllowedHosts: string[];
  /** Proxy addresses whose X-Forwarded-For is trusted (exact IPs). */
  trustedProxies: string[];
  /** JWT algorithms accepted from the OAuth issuer. */
  oauthAllowedAlgs: string[];
  /** Require mcp:read or mcp:write in OAuth tokens (default true). */
  oauthRequireScopes: boolean;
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

/** Parses a comma-separated subset of `known`; empty or "all" means everything. */
function parseSubset<T extends string>(
  raw: string | undefined,
  known: readonly T[],
  name: string
): T[] {
  const list = parseList(raw);
  if (list.length === 0 || list.some((v) => v.toLowerCase() === "all")) return [...known];
  return list.map((v) => {
    const match = known.find((k) => k.toLowerCase() === v.toLowerCase());
    if (!match) {
      throw new Error(`Invalid ${name} entry "${v}": expected any of ${known.join(", ")} or "all".`);
    }
    return match;
  });
}

/** True when `host` is a loopback bind address or name. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1" ||
    /^127(?:\.\d{1,3}){3}$/.test(h)
  );
}

function parseList(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function boundedInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number
): number {
  const v = parsePositiveInt(raw, fallback, name);
  if (v < min || v > max) {
    throw new Error(
      `Invalid environment variable ${name}=${v}: expected an integer between ${min} and ${max}.`
    );
  }
  return v;
}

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

function validateUrl(url: string, name: string): string {
  const cleaned = trimSlashes(url.trim());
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

  const rawApprovalMode = (env.MCP_APPROVAL_MODE ?? "auto").trim().toLowerCase();
  if (rawApprovalMode !== "auto" && rawApprovalMode !== "token") {
    throw new Error(`Invalid MCP_APPROVAL_MODE "${rawApprovalMode}": must be "auto" or "token".`);
  }
  const outboundAllowedHosts = [
    ...Object.values(projects).map((p) => p.baseUrl),
    aiGatewayPublicUrl,
    env.MCP_OAUTH_JWKS_URI?.trim(),
    env.MCP_AUDIT_WEBHOOK_URL?.trim(),
    ...parseList(env.MCP_OUTBOUND_ALLOWED_HOSTS),
  ].filter((h): h is string => !!h);

  return {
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
    httpHost: (env.MCP_HTTP_HOST ?? "127.0.0.1").trim(),
    httpPort: parsePositiveInt(env.MCP_HTTP_PORT, 3080, "MCP_HTTP_PORT"),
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
    publicUrl: env.MCP_PUBLIC_URL?.trim()
      ? validateUrl(env.MCP_PUBLIC_URL, "MCP_PUBLIC_URL")
      : undefined,
    trustProxyJwt: parseBoolean(env.MCP_TRUST_PROXY_JWT, false),
    corsOrigin: env.MCP_CORS_ORIGIN?.trim() || undefined,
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
    toolTimeoutMs: boundedInt(env.MCP_TOOL_TIMEOUT_MS, 60_000, "MCP_TOOL_TIMEOUT_MS", 1000, 900_000),
    upstreamTimeoutMs: boundedInt(env.MCP_UPSTREAM_TIMEOUT_MS, 30_000, "MCP_UPSTREAM_TIMEOUT_MS", 500, 600_000),
    maxUpstreamResponseBytes: boundedInt(
      env.MCP_MAX_UPSTREAM_RESPONSE_BYTES,
      8 * 1024 * 1024,
      "MCP_MAX_UPSTREAM_RESPONSE_BYTES",
      64 * 1024,
      256 * 1024 * 1024
    ),
    maxPages: boundedInt(env.MCP_MAX_PAGES, 50, "MCP_MAX_PAGES", 1, 1000),
    maxRows: boundedInt(env.MCP_MAX_ROWS, 5000, "MCP_MAX_ROWS", 1, 100_000),
    httpMaxBodyBytes: boundedInt(
      env.MCP_HTTP_MAX_BODY_BYTES,
      1024 * 1024,
      "MCP_HTTP_MAX_BODY_BYTES",
      1024,
      64 * 1024 * 1024
    ),
    httpHeadersTimeoutMs: boundedInt(env.MCP_HTTP_HEADERS_TIMEOUT_MS, 15_000, "MCP_HTTP_HEADERS_TIMEOUT_MS", 1000, 300_000),
    httpRequestTimeoutMs: boundedInt(env.MCP_HTTP_REQUEST_TIMEOUT_MS, 60_000, "MCP_HTTP_REQUEST_TIMEOUT_MS", 1000, 900_000),
    httpKeepAliveTimeoutMs: boundedInt(env.MCP_HTTP_KEEPALIVE_TIMEOUT_MS, 5_000, "MCP_HTTP_KEEPALIVE_TIMEOUT_MS", 1000, 300_000),
    httpMaxInflight: boundedInt(env.MCP_HTTP_MAX_INFLIGHT, 64, "MCP_HTTP_MAX_INFLIGHT", 1, 10_000),
    httpSessionMode: parseSessionMode(env.MCP_HTTP_SESSION_MODE),
    httpMaxSessions: boundedInt(env.MCP_HTTP_MAX_SESSIONS, 100, "MCP_HTTP_MAX_SESSIONS", 1, 10_000),
    httpSessionIdleMs: boundedInt(env.MCP_HTTP_SESSION_IDLE_MS, 15 * 60_000, "MCP_HTTP_SESSION_IDLE_MS", 10_000, 24 * 3_600_000),
    allowedHosts: parseList(env.MCP_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
    allowedOrigins: parseList(env.MCP_ALLOWED_ORIGINS ?? env.MCP_CORS_ORIGIN),
    allowUnauthenticated: parseBoolean(env.MCP_ALLOW_UNAUTHENTICATED, false),
    trustProxy: parseBoolean(env.MCP_TRUST_PROXY, false),
    approvalSecret: (env.MCP_APPROVAL_SECRET ?? env.MCP_HITL_SECRET)?.trim() || undefined,
    auditHmacKey: env.MCP_AUDIT_HMAC_KEY?.trim() || undefined,
    protectedLabels: Array.from(
      new Set(
        [
          "production",
          (env.LANGFUSE_DEFAULT_LABEL ?? "production").trim(),
          ...parseList(env.MCP_PROTECTED_LABELS),
        ]
          .filter(Boolean)
          .map((l) => l.toLowerCase())
      )
    ),
    maxUpstreamConcurrency: boundedInt(env.MCP_MAX_UPSTREAM_CONCURRENCY, 32, "MCP_MAX_UPSTREAM_CONCURRENCY", 1, 1024),
    markUntrusted: parseBoolean(env.MCP_MARK_UNTRUSTED, true),
    requireWriteApproval: parseBoolean(env.MCP_REQUIRE_WRITE_APPROVAL, false),
    shutdownTimeoutMs: boundedInt(env.MCP_SHUTDOWN_TIMEOUT_MS, 10_000, "MCP_SHUTDOWN_TIMEOUT_MS", 500, 120_000),
    toolsets: new Set(parseSubset(env.MCP_TOOLSETS, TOOLSETS, "MCP_TOOLSETS")),
    structuredOutput: parseBoolean(env.MCP_STRUCTURED_OUTPUT, true),
    approvalMode: rawApprovalMode,
    outboundAllowedHosts,
    trustedProxies: parseList(env.MCP_TRUSTED_PROXIES),
    oauthAllowedAlgs: parseSubset(env.MCP_OAUTH_ALLOWED_ALGS, SUPPORTED_JWT_ALGS, "MCP_OAUTH_ALLOWED_ALGS"),
    oauthRequireScopes: parseBoolean(env.MCP_OAUTH_REQUIRE_SCOPES, true),
  };
}

function parseSessionMode(raw: string | undefined): "stateless" | "stateful" {
  const v = (raw ?? "stateless").trim().toLowerCase();
  if (v !== "stateless" && v !== "stateful") {
    throw new Error(
      `Invalid MCP_HTTP_SESSION_MODE "${v}": must be "stateless" or "stateful".`
    );
  }
  return v;
}

/**
 * Startup security policy. Returns an error message (refuse to start) or null.
 * - HTTP mode requires auth (MCP_AUTH_TOKEN or MCP_OAUTH_ISSUER) unless
 *   MCP_ALLOW_UNAUTHENTICATED=true (also on loopback: DNS rebinding / local
 *   malware could otherwise drive write tools).
 * - OAuth requires an audience (MCP_OAUTH_AUDIENCE or MCP_PUBLIC_URL).
 * - OAuth requires a signature check (JWKS, or a verifying proxy).
 * - JWKS verification and MCP_TRUST_PROXY_JWT are mutually exclusive.
 * - MCP_REQUIRE_WRITE_APPROVAL requires a dedicated MCP_APPROVAL_SECRET.
 */
export function checkHttpExposure(config: ServerConfig): string | null {
  if (config.requireWriteApproval && (config.approvalSecret?.length ?? 0) < 32) {
    return "Refusing to start: MCP_REQUIRE_WRITE_APPROVAL=true needs MCP_APPROVAL_SECRET (>= 32 chars, distinct from MCP_AUTH_TOKEN) so approval tokens can be minted out-of-band.";
  }
  if (config.approvalSecret && config.approvalSecret.length < 32) {
    return "Refusing to start: MCP_APPROVAL_SECRET must be at least 32 characters.";
  }
  if (config.approvalSecret && config.authToken && config.approvalSecret === config.authToken) {
    return "Refusing to start: MCP_APPROVAL_SECRET must differ from MCP_AUTH_TOKEN.";
  }
  if (config.transport !== "http") return null;
  if (config.oauthIssuer && !config.oauthAudience && !config.publicUrl) {
    return "Refusing to start: MCP_OAUTH_ISSUER is set but neither MCP_OAUTH_AUDIENCE nor MCP_PUBLIC_URL is, so token audience cannot be enforced.";
  }
  if (config.oauthJwksUri && config.trustProxyJwt) {
    return "Refusing to start: MCP_OAUTH_JWKS_URI and MCP_TRUST_PROXY_JWT are mutually exclusive.";
  }
  if (config.oauthIssuer && !config.oauthJwksUri && !config.trustProxyJwt) {
    return "Refusing to start: MCP_OAUTH_ISSUER needs MCP_OAUTH_JWKS_URI so token signatures are verified (or MCP_TRUST_PROXY_JWT=true behind a proxy that verifies them).";
  }
  if (config.authToken || config.oauthIssuer) return null;
  if (config.allowUnauthenticated) return null;
  return (
    `Refusing to start: HTTP transport on ${config.httpHost} has no authentication. ` +
    `Set MCP_AUTH_TOKEN (e.g. \`openssl rand -hex 32\`) or MCP_OAUTH_ISSUER, ` +
    `or set MCP_ALLOW_UNAUTHENTICATED=true if an upstream proxy enforces auth.`
  );
}
