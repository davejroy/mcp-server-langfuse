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
      host.startsWith("169.254.") ||
      host.startsWith("fe80:")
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
  let text = JSON.stringify(payload, null, 2);
  if (options.redact) {
    text = redactSecrets(text);
  }
  if (text.length > options.maxChars) {
    const truncated = text.slice(0, options.maxChars);
    return `${truncated}\n\n... [TRUNCATED: response exceeded ${options.maxChars} chars; narrow your time range, limit, or filters.]`;
  }
  return text;
}
