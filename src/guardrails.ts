/**
 * Crash and resource guardrails shared by every transport and tool.
 *
 * - Per-tool-call context (AsyncLocalStorage) carrying an AbortSignal, so a
 *   tool timeout or client cancellation aborts every upstream fetch the tool
 *   started, including fetches made inside the Langfuse SDK.
 * - `boundedFetch`: fetch with a per-request timeout, caller/tool abort
 *   propagation, and a hard cap on response body bytes.
 * - `runWithTimeout`: bounded tool execution.
 * - `assertSafeJsonValue`: depth / size / prototype-pollution key checks for
 *   untrusted JSON (HTTP bodies and tool arguments).
 * - `capToolResultSize`: truncates oversized tool results with a marker.
 * - `installProcessGuards`: uncaughtException / unhandledRejection handlers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { assertOutboundAllowed } from "./net.js";
import { redactSecrets } from "./security.js";

// ---------------------------------------------------------------------------
// Limits (configured once at startup from ServerConfig; safe defaults here)
// ---------------------------------------------------------------------------

export interface GuardrailLimits {
  /** Per upstream HTTP request timeout (ms). */
  upstreamTimeoutMs: number;
  /** Maximum upstream response body size (bytes). */
  maxUpstreamResponseBytes: number;
  /** Maximum concurrent outbound requests (process-wide). */
  maxConcurrentUpstream: number;
  /** Maximum requests queued for an upstream slot before failing fast. */
  maxUpstreamQueue: number;
}

const limits: GuardrailLimits = {
  upstreamTimeoutMs: 20_000,
  maxUpstreamResponseBytes: 8 * 1024 * 1024,
  maxConcurrentUpstream: 32,
  maxUpstreamQueue: 512,
};

export function configureGuardrails(next: Partial<GuardrailLimits>): void {
  if (next.upstreamTimeoutMs !== undefined && next.upstreamTimeoutMs > 0) {
    limits.upstreamTimeoutMs = next.upstreamTimeoutMs;
  }
  if (next.maxUpstreamResponseBytes !== undefined && next.maxUpstreamResponseBytes > 0) {
    limits.maxUpstreamResponseBytes = next.maxUpstreamResponseBytes;
  }
  if (next.maxConcurrentUpstream !== undefined && next.maxConcurrentUpstream > 0) {
    limits.maxConcurrentUpstream = next.maxConcurrentUpstream;
  }
  if (next.maxUpstreamQueue !== undefined && next.maxUpstreamQueue >= 0) {
    limits.maxUpstreamQueue = next.maxUpstreamQueue;
  }
}

// ---------------------------------------------------------------------------
// Process-wide upstream concurrency limit
// ---------------------------------------------------------------------------

/** Raised when too many upstream requests are already queued. */
export class UpstreamBusyError extends Error {
  constructor() {
    super("Upstream request queue is full; retry later.");
    this.name = "UpstreamBusyError";
  }
}

let activeUpstream = 0;
const upstreamWaiters: Array<() => void> = [];

/** Current in-flight / queued upstream requests (diagnostics, tests). */
export function upstreamStats(): { active: number; queued: number } {
  return { active: activeUpstream, queued: upstreamWaiters.length };
}

/**
 * Acquires an upstream slot. Bounds the total outbound fan-out (e.g. a
 * prompts/list that enriches 50 prompts, or many parallel tool calls) no
 * matter how requests arrive. Waiting honours `signal` (timeouts / cancel).
 */
async function acquireUpstream(signal: AbortSignal): Promise<() => void> {
  const release = () => {
    activeUpstream -= 1;
    const next = upstreamWaiters.shift();
    if (next) next();
  };
  if (activeUpstream < limits.maxConcurrentUpstream) {
    activeUpstream += 1;
    return release;
  }
  if (upstreamWaiters.length >= limits.maxUpstreamQueue) throw new UpstreamBusyError();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const i = upstreamWaiters.indexOf(wake);
      if (i >= 0) upstreamWaiters.splice(i, 1);
      reject(signal.reason ?? new Error("aborted"));
    };
    const wake = () => {
      signal.removeEventListener("abort", onAbort);
      activeUpstream += 1;
      resolve();
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    upstreamWaiters.push(wake);
  });
  return release;
}

export function getGuardrailLimits(): Readonly<GuardrailLimits> {
  return limits;
}

// ---------------------------------------------------------------------------
// Tool-call context
// ---------------------------------------------------------------------------

interface ToolCallContext {
  signal: AbortSignal;
  tool: string;
}

const toolContext = new AsyncLocalStorage<ToolCallContext>();

/** AbortSignal of the tool call currently executing (if any). */
export function currentToolSignal(): AbortSignal | undefined {
  return toolContext.getStore()?.signal;
}

/** Error thrown when a tool call exceeds its execution budget. */
export class ToolTimeoutError extends Error {
  constructor(
    public readonly tool: string,
    public readonly timeoutMs: number
  ) {
    super(
      `Tool '${tool}' exceeded its ${timeoutMs} ms execution budget and was aborted. Narrow the time range, limit, or filters and retry.`
    );
    this.name = "ToolTimeoutError";
  }
}

/**
 * Runs `fn` with a hard deadline. The AbortSignal handed to `fn` (and exposed
 * via {@link currentToolSignal} to every fetch it makes) fires when the
 * deadline passes or when `parentSignal` aborts (client cancellation). The
 * returned promise always settles by the deadline, even if `fn` ignores the
 * signal.
 */
export async function runWithTimeout<T>(
  tool: string,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  parentSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new ToolTimeoutError(tool, timeoutMs);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      toolContext.run({ signal: controller.signal, tool }, () => fn(controller.signal)),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

// ---------------------------------------------------------------------------
// Bounded fetch
// ---------------------------------------------------------------------------

/** Error raised when an upstream response body exceeds the byte cap. */
export class ResponseTooLargeError extends Error {
  constructor(public readonly maxBytes: number, url?: string) {
    super(
      `Upstream response${url ? ` from ${url.split("?")[0]}` : ""} exceeded ${maxBytes} bytes and was discarded. Narrow the query (time range, limit, fields).`
    );
    this.name = "ResponseTooLargeError";
  }
}

/** Error raised when an upstream request exceeds the per-request timeout. */
export class UpstreamTimeoutError extends Error {
  constructor(public readonly timeoutMs: number, url?: string) {
    super(
      `Upstream request${url ? ` to ${url.split("?")[0]}` : ""} timed out after ${timeoutMs} ms.`
    );
    this.name = "UpstreamTimeoutError";
  }
}

function limitStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  url: string | undefined
): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          controller.error(new ResponseTooLargeError(maxBytes, url));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

export interface BoundedFetchOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Underlying fetch implementation (tests). */
  fetchImpl?: typeof fetch;
}

/**
 * `fetch` with a per-request timeout, propagation of the current tool-call
 * AbortSignal, and a response-body byte cap. A declared Content-Length over
 * the cap is refused up front; otherwise the body stream errors as soon as
 * the cap is crossed, so a huge upstream payload is never buffered whole.
 *
 * The target must pass the outbound allowlist (net.ts), and redirects are
 * returned rather than followed, so a 3xx cannot carry credentials to a host
 * outside it.
 */
export async function boundedFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: BoundedFetchOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? limits.upstreamTimeoutMs;
  const maxBytes = options.maxResponseBytes ?? limits.maxUpstreamResponseBytes;
  const doFetch = options.fetchImpl ?? fetch;
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

  assertOutboundAllowed(url);

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signals: AbortSignal[] = [timeoutSignal];
  const toolSignal = currentToolSignal();
  if (toolSignal) signals.push(toolSignal);
  if (init.signal) signals.push(init.signal);
  const signal = signals.length === 1 ? timeoutSignal : AbortSignal.any(signals);

  let res: Response;
  let release: (() => void) | undefined;
  try {
    release = await acquireUpstream(signal);
    res = await doFetch(input, { ...init, redirect: "manual", signal });
  } catch (err) {
    release?.();
    if (timeoutSignal.aborted && !toolSignal?.aborted && !init.signal?.aborted) {
      throw new UpstreamTimeoutError(timeoutMs, url);
    }
    if (toolSignal?.aborted && toolSignal.reason instanceof Error) {
      throw toolSignal.reason;
    }
    throw err;
  }
  // The slot covers connection + headers; body streaming is bounded by the
  // timeout signal and the byte cap.
  release();

  const declared = Number(res.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    throw new ResponseTooLargeError(maxBytes, url);
  }
  if (!res.body) return res;

  const limited = new Response(limitStream(res.body, maxBytes, url), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
  // Response.url is read-only on constructed responses; keep it for errors.
  Object.defineProperty(limited, "url", { value: res.url || url });
  return limited;
}

// ---------------------------------------------------------------------------
// Untrusted JSON shape checks
// ---------------------------------------------------------------------------

export const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface JsonShapeLimits {
  maxDepth: number;
  maxKeys: number;
  maxArrayLength: number;
  maxStringLength: number;
}

export const DEFAULT_JSON_LIMITS: JsonShapeLimits = {
  maxDepth: 32,
  maxKeys: 10_000,
  maxArrayLength: 10_000,
  maxStringLength: 1_000_000,
};

/** Thrown by {@link assertSafeJsonValue}. */
export class UnsafeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeInputError";
  }
}

/**
 * Walks an untrusted JSON value iteratively (no recursion, so no stack
 * overflow on hostile nesting) and rejects prototype-pollution keys and
 * values exceeding depth / key / array / string limits.
 */
export function assertSafeJsonValue(
  value: unknown,
  partial: Partial<JsonShapeLimits> = {}
): void {
  const lim = { ...DEFAULT_JSON_LIMITS, ...partial };
  const stack: Array<{ v: unknown; depth: number; path: string }> = [
    { v: value, depth: 0, path: "$" },
  ];
  let keys = 0;
  while (stack.length > 0) {
    const { v, depth, path } = stack.pop()!;
    if (typeof v === "string") {
      if (v.length > lim.maxStringLength) {
        throw new UnsafeInputError(
          `String at ${path} exceeds ${lim.maxStringLength} characters.`
        );
      }
      continue;
    }
    if (v === null || typeof v !== "object") continue;
    if (depth >= lim.maxDepth) {
      throw new UnsafeInputError(`Input nesting exceeds depth ${lim.maxDepth}.`);
    }
    if (Array.isArray(v)) {
      if (v.length > lim.maxArrayLength) {
        throw new UnsafeInputError(
          `Array at ${path} exceeds ${lim.maxArrayLength} items.`
        );
      }
      for (let i = 0; i < v.length; i++) {
        stack.push({ v: v[i], depth: depth + 1, path: `${path}[${i}]` });
      }
      continue;
    }
    for (const key of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new UnsafeInputError(`Forbidden key '${key}' at ${path}.`);
      }
      keys += 1;
      if (keys > lim.maxKeys) {
        throw new UnsafeInputError(`Input exceeds ${lim.maxKeys} object keys.`);
      }
      stack.push({
        v: (v as Record<string, unknown>)[key],
        depth: depth + 1,
        path: `${path}.${key.slice(0, 64)}`,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Tool result size cap
// ---------------------------------------------------------------------------

export const TRUNCATION_MARKER = "[TRUNCATED";

interface TextLike {
  type: string;
  text?: string;
}

/**
 * Bounds the total text size of a tool result. Text items beyond the budget
 * are truncated with a marker so a giant Langfuse payload can never blow the
 * client's context window or the HTTP response.
 */
export function capToolResultSize<R extends { content?: unknown }>(
  result: R,
  maxChars: number
): R {
  const content = Array.isArray(result.content) ? (result.content as TextLike[]) : [];
  let budget = maxChars;
  let changed = false;
  const next = content.map((item) => {
    if (item?.type !== "text" || typeof item.text !== "string") return item;
    if (item.text.length <= budget) {
      budget -= item.text.length;
      return item;
    }
    changed = true;
    const kept = item.text.slice(0, Math.max(0, budget));
    budget = 0;
    return {
      ...item,
      text: `${kept}\n\n... ${TRUNCATION_MARKER}: tool result exceeded ${maxChars} chars; narrow your time range, limit, or filters.]`,
    };
  });
  return changed ? { ...result, content: next } : result;
}

// ---------------------------------------------------------------------------
// Process-level guards
// ---------------------------------------------------------------------------

export interface ProcessGuardOptions {
  /** Graceful shutdown hook run before exiting on an uncaught exception. */
  onFatal: (reason: string) => Promise<void>;
  /** Hard deadline for the graceful shutdown before forcing exit (ms). */
  shutdownDeadlineMs: number;
  log?: (message: string) => void;
  exit?: (code: number) => void;
  proc?: NodeJS.EventEmitter;
}

/** Formats an unknown thrown value for logs: name + message + stack, redacted. */
export function describeForLog(err: unknown): string {
  if (err instanceof Error) {
    return redactSecrets(`${err.name}: ${err.message}\n${err.stack ?? ""}`).slice(0, 4000);
  }
  try {
    return redactSecrets(typeof err === "string" ? err : JSON.stringify(err)).slice(0, 4000);
  } catch {
    return "[unserializable error]";
  }
}

/**
 * Installs process-wide crash guards:
 * - `unhandledRejection`: logged (redacted) and survived. A stray rejected
 *   promise must not take down a server that is serving other clients.
 * - `uncaughtException`: logged, then a bounded graceful shutdown and exit(1)
 *   so the supervisor (Docker `restart: unless-stopped`) restarts a clean
 *   process rather than leaving it running in an unknown state.
 *
 * Returns a function that removes the handlers (tests).
 */
export function installProcessGuards(opts: ProcessGuardOptions): () => void {
  const proc = opts.proc ?? process;
  const log = opts.log ?? ((m: string) => console.error(m));
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let fatalInProgress = false;

  const onRejection = (reason: unknown) => {
    log(`[guard] unhandledRejection (process kept alive): ${describeForLog(reason)}`);
  };

  const onException = (err: unknown) => {
    log(`[guard] uncaughtException: ${describeForLog(err)}`);
    if (fatalInProgress) return;
    fatalInProgress = true;
    const force = setTimeout(() => exit(1), opts.shutdownDeadlineMs);
    force.unref?.();
    opts
      .onFatal("uncaughtException")
      .catch((e) => log(`[guard] shutdown error: ${describeForLog(e)}`))
      .finally(() => {
        clearTimeout(force);
        exit(1);
      });
  };

  proc.on("unhandledRejection", onRejection);
  proc.on("uncaughtException", onException);
  return () => {
    proc.off("unhandledRejection", onRejection);
    proc.off("uncaughtException", onException);
  };
}
