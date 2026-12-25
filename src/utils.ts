import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { redactSecrets, serializeSafePayload } from "./security.js";

/**
 * Valid Langfuse mustache variable name: starts with a letter, followed by
 * letters, digits, or underscores (e.g., `user_name`, `step1`).
 */
export const VARIABLE_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/**
 * Longest template the linter / variable extractor will scan. Prompts larger
 * than this are still stored and served; only the lint is skipped.
 */
export const MAX_LINT_CHARS = 500_000;

interface Placeholder {
  /** Raw text between `{{` and `}}`. */
  inner: string;
}

/**
 * Linear-time mustache scanner (replaces the former backtracking regexes,
 * which were cubic / quadratic on inputs like "{{" + 20 KB of spaces).
 * Uses only indexOf, so the total work is O(n).
 */
function scanPlaceholders(template: string): {
  placeholders: Placeholder[];
  unclosed: number;
} {
  const placeholders: Placeholder[] = [];
  let unclosed = 0;
  let pos = 0;
  const text = template.length > MAX_LINT_CHARS ? template.slice(0, MAX_LINT_CHARS) : template;
  // `close` caches the first "}}" at/after the current scan point so the
  // search is never repeated over the same bytes.
  let close = -2;
  while (pos < text.length) {
    const open = text.indexOf("{{", pos);
    if (open === -1) break;
    if (close !== -1 && close < open + 2) close = text.indexOf("}}", open + 2);
    if (close === -1) {
      // No closing braces remain: every remaining "{{" is unclosed.
      for (let p = open; p !== -1; p = text.indexOf("{{", p + 2)) unclosed += 1;
      break;
    }
    const nextOpen = text.indexOf("{{", open + 2);
    if (nextOpen !== -1 && nextOpen < close) {
      unclosed += 1;
      pos = nextOpen;
      continue;
    }
    placeholders.push({ inner: text.slice(open + 2, close) });
    pos = close + 2;
  }
  return { placeholders, unclosed };
}

export function isValidVariableName(variable: string): boolean {
  return VARIABLE_REGEX.test(variable.trim());
}

export function extractVariables(mustacheString: string): string[] {
  const names = scanPlaceholders(mustacheString)
    .placeholders.filter((p) => !p.inner.includes("{") && !p.inner.includes("}"))
    .map((p) => p.inner.trim())
    .filter(isValidVariableName);
  return [...new Set(names)];
}

export interface TemplateLintResult {
  valid: boolean;
  variables: string[];
  warnings: string[];
}

export function lintPromptTemplate(template: string): TemplateLintResult {
  const warnings: string[] = [];
  if (template.length > MAX_LINT_CHARS) {
    warnings.push(`Template exceeds ${MAX_LINT_CHARS} chars; only the first ${MAX_LINT_CHARS} were linted.`);
  }
  const { placeholders, unclosed } = scanPlaceholders(template);
  const multiline = placeholders.filter((p) => p.inner.includes("\n")).length;
  if (multiline > 0) {
    warnings.push(
      `Found ${multiline} multiline mustache placeholder(s); Langfuse variables should be single-line.`
    );
  }
  if (unclosed > 0) {
    warnings.push(`Found ${unclosed} unclosed "{{" placeholder(s).`);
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

/**
 * Formats a successful MCP tool result with secret redaction and response size
 * bounding to mitigate OWASP LLM02 (Sensitive Info Disclosure) and LLM10 (DoS).
 */
const outputDefaults = { redact: true, maxChars: 64_000, structured: true };

/** Applies MCP_REDACT_SECRETS, MCP_MAX_RESPONSE_CHARS and MCP_STRUCTURED_OUTPUT. */
export function configureOutput(opts: {
  redact: boolean;
  maxChars: number;
  structured?: boolean;
}): void {
  outputDefaults.redact = opts.redact;
  outputDefaults.maxChars = opts.maxChars;
  outputDefaults.structured = opts.structured ?? true;
}

export function okResult(
  payload: unknown,
  options: { redact?: boolean; maxChars?: number } = {}
): CallToolResult {
  const redact = options.redact ?? outputDefaults.redact;
  const maxChars = options.maxChars ?? outputDefaults.maxChars;
  const text = serializeSafePayload(payload, { redact, maxChars });
  const result: CallToolResult = { content: [{ type: "text", text }] };
  // Object payloads that fit the cap are also returned as structuredContent,
  // taken from the same redacted text so the two can never differ.
  if (
    outputDefaults.structured &&
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    text.length <= maxChars
  ) {
    try {
      result.structuredContent = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // The text block alone is still a complete answer.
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
 * Synchronous best-effort error description for tool results. Never yields
 * `[object Response]` / `[object Object]`:
 * - a raw fetch `Response` thrown by the Langfuse SDK is rendered as its HTTP
 *   status, URL path and (when the SDK attached it as `.error`) the parsed
 *   error body; the body stream itself cannot be read synchronously;
 * - `Error`s use their message (plus `cause` message when present);
 * - plain objects are JSON-serialized (bounded).
 */
export function describeErrorSync(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeMsg =
      cause instanceof Error && cause.message && !error.message.includes(cause.message)
        ? ` (cause: ${cause.message})`
        : "";
    return `${error.message || error.name}${causeMsg}`;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number" &&
    "headers" in (error as object)
  ) {
    const res = error as {
      status: number;
      statusText?: string;
      url?: string;
      error?: unknown;
    };
    const path = res.url ? res.url.split("?")[0] : "";
    const hint =
      res.status === 404
        ? " (endpoint not found; on Langfuse v4 the legacy v1 read APIs are removed)"
        : "";
    let body = "";
    if (res.error !== undefined && res.error !== null) {
      body = `: ${safeStringify(res.error).slice(0, 300)}`;
    }
    return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${path ? ` from ${path}` : ""}${hint}${body}`;
  }
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    return safeStringify(error).slice(0, 1000);
  }
  return String(error ?? "Unknown error");
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "[unserializable]";
  }
}
