import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { redactSecrets, serializeSafePayload } from "./security.js";

/**
 * Valid Langfuse mustache variable name: starts with a letter, followed by
 * letters, digits, or underscores (e.g., `user_name`, `step1`).
 */
export const VARIABLE_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/** Matches mustache placeholders like `{{variable}}` or `{{ variable }}`. */
export const MUSTACHE_REGEX = /{{\s*([^{}]*?)\s*}}/g;

/** Matches mustache placeholders that span multiple lines (usually a typo). */
export const MULTILINE_VARIABLE_REGEX = /{{[^}]*\n[^}]*}}/g;

/** Matches unclosed opening mustache braces. */
export const UNCLOSED_VARIABLE_REGEX = /{{(?![^{]*}})/g;

export function isValidVariableName(variable: string): boolean {
  return VARIABLE_REGEX.test(variable.trim());
}

export function extractVariables(mustacheString: string): string[] {
  const matches = Array.from(mustacheString.matchAll(MUSTACHE_REGEX))
    .map((match) => match[1].trim())
    .filter(isValidVariableName);
  return [...new Set(matches)];
}

export interface TemplateLintResult {
  valid: boolean;
  variables: string[];
  warnings: string[];
}

export function lintPromptTemplate(template: string): TemplateLintResult {
  const warnings: string[] = [];
  const multilineMatches = template.match(MULTILINE_VARIABLE_REGEX);
  if (multilineMatches && multilineMatches.length > 0) {
    warnings.push(
      `Found ${multilineMatches.length} multiline mustache placeholder(s); Langfuse variables should be single-line.`
    );
  }
  const unclosedMatches = template.match(UNCLOSED_VARIABLE_REGEX);
  if (unclosedMatches && unclosedMatches.length > 0) {
    warnings.push(
      `Found ${unclosedMatches.length} unclosed "{{" placeholder(s).`
    );
  }
  const variables = extractVariables(template);
  return {
    valid: warnings.length === 0,
    variables,
    warnings,
  };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, concurrency);
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await mapper(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

export function resolveTimeRange(
  fromTimestamp?: string,
  toTimestamp?: string,
  defaultHours = 24
): { fromTimestamp: string; toTimestamp: string } {
  const now = new Date();
  const to = toTimestamp ?? now.toISOString();
  const from =
    fromTimestamp ??
    new Date(now.getTime() - defaultHours * 60 * 60 * 1000).toISOString();
  return { fromTimestamp: from, toTimestamp: to };
}

/** Process-wide result defaults, set once from config at startup. */
const resultDefaults = { redact: true, maxChars: 64_000, structured: true };

export function configureResults(opts: {
  redact?: boolean;
  maxChars?: number;
  structured?: boolean;
}): void {
  if (opts.redact !== undefined) resultDefaults.redact = opts.redact;
  if (opts.maxChars !== undefined) resultDefaults.maxChars = opts.maxChars;
  if (opts.structured !== undefined) resultDefaults.structured = opts.structured;
}

/**
 * Formats a successful MCP tool result with secret redaction and response size
 * bounding (OWASP LLM02 / LLM10). When the payload is a JSON object that fits
 * the size bound, it is also returned as `structuredContent` (redacted the
 * same way) so clients can read fields without parsing text.
 */
export function okResult(
  payload: unknown,
  options: { redact?: boolean; maxChars?: number } = {}
): CallToolResult {
  const redact = options.redact ?? resultDefaults.redact;
  const maxChars = options.maxChars ?? resultDefaults.maxChars;
  const text = serializeSafePayload(payload, { redact, maxChars });
  const result: CallToolResult = { content: [{ type: "text", text }] };
  const truncated = text.length > maxChars;
  if (
    resultDefaults.structured &&
    !truncated &&
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload)
  ) {
    try {
      result.structuredContent = JSON.parse(
        redact ? redactSecrets(JSON.stringify(payload)) : JSON.stringify(payload)
      ) as Record<string, unknown>;
    } catch {
      // Text block alone is still a complete answer.
    }
  }
  return result;
}

/**
 * Formats an MCP tool error result with secret redaction and length bounding so
 * upstream error responses never leak credentials or stack dumps.
 */
export function errorResult(context: string, error: unknown): CallToolResult {
  const raw = describeErrorSync(error);
  const safeMessage = redactSecrets(raw).slice(0, 1000);
  return {
    content: [
      {
        type: "text",
        text: `${context}: ${safeMessage}`,
      },
    ],
    isError: true,
  };
}

/**
 * Synchronous best-effort error description for tool results. A raw fetch
 * `Response` thrown by the Langfuse SDK is rendered as its HTTP status and
 * URL path (its body cannot be read synchronously) instead of
 * `[object Response]`.
 */
export function describeErrorSync(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number" &&
    "headers" in (error as object)
  ) {
    const res = error as { status: number; statusText?: string; url?: string };
    const path = res.url ? res.url.split("?")[0] : "";
    const hint =
      res.status === 404
        ? " (endpoint not found; on Langfuse v4 the legacy v1 read APIs are removed)"
        : "";
    return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${path ? ` from ${path}` : ""}${hint}`;
  }
  if (typeof error === "string") return error;
  return String(error ?? "Unknown error");
}
