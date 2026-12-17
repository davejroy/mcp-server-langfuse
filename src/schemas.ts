/**
 * Input-validation building blocks for MCP tool arguments.
 *
 * Every string argument has a length cap, every array an item cap, and every
 * free-form JSON value (`config`, `metadata`, `expectedOutput`) is checked for
 * depth, size, and prototype-pollution keys before it reaches a handler.
 */

import { z } from "zod";
import { assertSafeJsonValue, UnsafeInputError } from "./guardrails.js";

export const INPUT_LIMITS = {
  /** Project profile names. */
  project: 128,
  /** Langfuse object IDs (trace, session, observation, score, config). */
  id: 512,
  /** Names (prompt, dataset, score, trace, model, run). */
  name: 512,
  /** Labels. */
  label: 128,
  /** Opaque pagination cursors. */
  cursor: 4096,
  /** ISO 8601 timestamps. */
  timestamp: 64,
  /** Comments / commit messages. */
  comment: 8192,
  /** Prompt bodies and template variable values. */
  text: 200_000,
  /** Items in tag / label arrays. */
  listItems: 50,
  /** Messages in a chat prompt. */
  chatMessages: 500,
  /** Serialized size of a free-form JSON argument (chars). */
  jsonChars: 256_000,
  /** Keys in a free-form JSON argument. */
  jsonKeys: 2_000,
  /** Nesting depth of a free-form JSON argument. */
  jsonDepth: 16,
} as const;

/** True when `value` parses as a date/time (ISO 8601 recommended). */
export function isTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

/** ISO 8601 timestamp string, length-capped and parse-checked. */
export const timestamp = () =>
  z
    .string()
    .trim()
    .max(INPUT_LIMITS.timestamp)
    .refine(isTimestamp, { message: "must be an ISO 8601 timestamp" });

/** Bounded list of short strings (tags, labels). */
export const stringList = (itemMax: number = INPUT_LIMITS.name) =>
  z.array(z.string().trim().min(1).max(itemMax)).max(INPUT_LIMITS.listItems);

function checkJson(value: unknown, ctx: z.RefinementCtx): void {
  if (value === undefined) return;
  try {
    assertSafeJsonValue(value, {
      maxDepth: INPUT_LIMITS.jsonDepth,
      maxKeys: INPUT_LIMITS.jsonKeys,
      maxArrayLength: 5_000,
      maxStringLength: INPUT_LIMITS.text,
    });
    const serialized = JSON.stringify(value) ?? "";
    if (serialized.length > INPUT_LIMITS.jsonChars) {
      ctx.addIssue({
        code: "custom",
        message: `JSON value exceeds ${INPUT_LIMITS.jsonChars} characters when serialized.`,
      });
    }
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof UnsafeInputError ? err.message : "Value is not valid JSON.",
    });
  }
}

/** Free-form JSON value with depth/size/prototype-pollution checks. */
export const safeJson = () => z.unknown().superRefine(checkJson);

/** Free-form JSON object with bounded keys and safe values. */
export const safeRecord = () =>
  z.record(z.string().max(256), z.unknown()).superRefine(checkJson);
