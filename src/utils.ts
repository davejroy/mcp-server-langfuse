import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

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

/**
 * Checks whether a candidate variable name conforms to Langfuse naming rules.
 */
export function isValidVariableName(variable: string): boolean {
  return VARIABLE_REGEX.test(variable.trim());
}

/**
 * Extracts unique, valid mustache variable names from a prompt template string.
 */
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

/**
 * Lints a Langfuse prompt template (text or serialized chat messages) for common
 * authoring mistakes such as unclosed braces or multiline variables.
 */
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

/**
 * Executes an async mapper over `items` with a bounded concurrency limit to
 * avoid saturating a self-hosted Langfuse API with N+1 parallel bursts.
 */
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

/**
 * Resolves a bounded ISO-8601 time range, defaulting to the last `defaultHours`
 * hours when callers omit `fromTimestamp` so Langfuse queries stay fast.
 */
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
 * Formats a successful MCP tool result as pretty-printed JSON text.
 */
export function okResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Formats an MCP tool error result with a clean diagnostic message.
 */
export function errorResult(context: string, error: unknown): CallToolResult {
  const message =
    error instanceof Error ? error.message : String(error ?? "Unknown error");
  return {
    content: [
      {
        type: "text",
        text: `${context}: ${message}`,
      },
    ],
    isError: true,
  };
}
