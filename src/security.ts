/**
 * Security controls aligned with OWASP Top 10 for LLM Applications (2025):
 * - Secret redaction in logs, error messages, and telemetry payloads (LLM02)
 * - Response size bounding to prevent context-window DoS (LLM10)
 * - SSRF / metadata-IP protection for outbound URLs (LLM06 / API7)
 */

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bsk-lf-[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED_LANGFUSE_SECRET]" },
  { pattern: /\bpk-lf-[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED_LANGFUSE_PUBLIC]" },
  { pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, replacement: "$1 [REDACTED_TOKEN]" },
];

/**
 * Redacts common API keys, Langfuse secrets, GitHub PATs, and auth headers
 * from arbitrary text so credentials are never leaked to MCP clients or logs.
 */
export function redactSecrets(input: string): string {
  let out = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Checks whether a URL targets cloud metadata endpoints (169.254.169.254,
 * metadata.google.internal, link-local IPv6) to prevent SSRF.
 */
export function isBlockedMetadataHost(urlString: string): boolean {
  try {
    const { hostname } = new URL(urlString);
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "169.254.169.254" ||
      host === "metadata.google.internal" ||
      host === "metadata.goog" ||
      host === "0.0.0.0" ||
      host === "::" ||
      host.startsWith("169.254.") ||
      host.startsWith("fe80:") ||
      // IPv4-mapped IPv6 link-local (URL normalizes ::ffff:169.254.x.y to hex)
      host.startsWith("::ffff:169.254.") ||
      host.startsWith("::ffff:a9fe:") ||
      // AWS IMDS over IPv6
      host === "fd00:ec2::254"
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Serializes a JSON payload with optional secret redaction and strict character
 * bounding to prevent oversized Langfuse traces from exhausting LLM context.
 */
export function serializeSafePayload(
  payload: unknown,
  options: { redact: boolean; maxChars: number }
): string {
  // Truncate oversized string fields *before* stringifying so a single huge
  // trace input/output cannot multiply peak memory (pretty-print + redact).
  let text = JSON.stringify(truncateLongStrings(payload, options.maxChars), null, 2) ?? "null";
  if (options.redact) {
    text = redactSecrets(text);
  }
  if (text.length > options.maxChars) {
    const truncated = text.slice(0, options.maxChars);
    return `${truncated}\n\n... [TRUNCATED: response exceeded ${options.maxChars} chars; narrow your time range, limit, or filters.]`;
  }
  return text;
}

/** Marker appended to string fields shortened by {@link truncateLongStrings}. */
export const FIELD_TRUNCATION_MARKER = "...[TRUNCATED_FIELD]";

/**
 * Returns a copy of `value` in which every string longer than `maxChars` is
 * cut with a marker. Iterative (no recursion). An object that contains itself
 * becomes "[Circular]"; one that merely appears twice is copied both times.
 */
export function truncateLongStrings(value: unknown, maxChars: number): unknown {
  const cut = (s: string) =>
    s.length > maxChars ? `${s.slice(0, maxChars)}${FIELD_TRUNCATION_MARKER}` : s;
  if (typeof value === "string") return cut(value);
  if (value === null || typeof value !== "object") return value;
  /** The objects between a value and the root. */
  interface Path {
    src: object;
    parent: Path | undefined;
  }
  const isOnPath = (path: Path | undefined, target: object): boolean => {
    for (let p = path; p; p = p.parent) if (p.src === target) return true;
    return false;
  };
  const rootOut: unknown = Array.isArray(value) ? [] : {};
  const stack: Array<{ path: Path; dst: Record<string, unknown> | unknown[] }> = [
    { path: { src: value, parent: undefined }, dst: rootOut as Record<string, unknown> },
  ];
  while (stack.length > 0) {
    const { path, dst } = stack.pop()!;
    for (const [k, raw] of Object.entries(path.src)) {
      const v =
        raw !== null && typeof raw === "object" && typeof (raw as { toJSON?: unknown }).toJSON === "function"
          ? (raw as { toJSON: () => unknown }).toJSON()
          : raw;
      let out: unknown = v;
      if (typeof v === "string") out = cut(v);
      else if (v !== null && typeof v === "object") {
        if (isOnPath(path, v)) {
          out = "[Circular]";
        } else {
          out = Array.isArray(v) ? [] : {};
          stack.push({ path: { src: v, parent: path }, dst: out as Record<string, unknown> });
        }
      }
      if (Array.isArray(dst)) dst[Number(k)] = out;
      else Object.defineProperty(dst, k, { value: out, enumerable: true, writable: true, configurable: true });
    }
  }
  return rootOut;
}
