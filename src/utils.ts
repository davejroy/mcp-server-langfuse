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

/**
 * Formats a successful MCP tool result with secret redaction and response size
 * bounding to mitigate OWASP LLM02 (Sensitive Info Disclosure) and LLM10 (DoS).
 */
export function okResult(
  payload: unknown,
  options: { redact?: boolean; maxChars?: number } = {}
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: serializeSafePayload(payload, {
          redact: options.redact ?? true,
          maxChars: options.maxChars ?? 64_000,
        }),
      },
    ],
  };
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
