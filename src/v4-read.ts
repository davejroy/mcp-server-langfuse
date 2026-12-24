/**
 * Langfuse v4 read-path adapter.
 *
 * Langfuse v4 (`LANGFUSE_MIGRATION_V4_WRITE_MODE=events_only`, the default)
 * removes the legacy v1 read endpoints (`GET /traces`, `/sessions`, `/scores`,
 * `/observations`, `/metrics/daily`, `/datasets/{name}/runs`); they return 404.
 * Replacements, per https://langfuse.com/faq/all/deprecated-api-migration :
 *
 * | Legacy v1                     | v4 replacement                                   |
 * | ----------------------------- | ------------------------------------------------ |
 * | GET /traces, /traces/{id}     | GET /v2/observations (group rows by traceId)     |
 * | GET /sessions, /sessions/{id} | GET /v2/observations (filter/group by sessionId) |
 * | GET /observations             | GET /v2/observations                             |
 * | GET /metrics/daily            | GET /v2/metrics (timeDimension: day)             |
 * | GET /scores, /v2/scores       | GET /v3/scores                                   |
 * | GET /datasets/{n}/runs        | GET /v2/datasets/{n} + GET /experiments          |
 *
 * Every fetcher here goes through `registry.fetchWithFallback`, so
 * `LANGFUSE_API_VERSION=auto` keeps working against Langfuse v3 (v4 endpoint 404 ->
 * legacy SDK call) and `LANGFUSE_API_VERSION=v1` keeps calling the legacy SDK only.
 *
 * The pure helpers (query builders, row normalizers, grouping) take no I/O and
 * are unit-tested directly.
 */

import type { ObservationLike } from "./governance.js";
import { redactSecrets } from "./security.js";
import { describeErrorSync } from "./utils.js";
import type {
  LangfuseProjectRegistry,
  ProjectContext,
  ReadApiVersion,
} from "./langfuse-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One row of `GET /api/public/v2/observations` (only requested groups are present). */
export type ObservationRow = Record<string, unknown> & {
  id?: string;
  traceId?: string;
  startTime?: string;
  endTime?: string | null;
  parentObservationId?: string | null;
  type?: string;
  name?: string | null;
  level?: string | null;
  statusMessage?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  environment?: string | null;
  isRootObservation?: boolean;
  traceName?: string | null;
  tags?: string[] | null;
  input?: unknown;
  output?: unknown;
  metadata?: unknown;
  usageDetails?: Record<string, number> | null;
  inputUsage?: number | null;
  outputUsage?: number | null;
  totalUsage?: number | null;
  totalCost?: number | string | null;
  calculatedTotalCost?: number | string | null;
  latency?: number | null;
};

/** Structured filter condition accepted by v2 observations and v2 metrics. */
export interface FilterCondition {
  type: "string" | "stringOptions" | "arrayOptions" | "boolean" | "datetime" | "number";
  column: string;
  operator: string;
  value: unknown;
}

export interface TimeRange {
  fromTimestamp: string;
  toTimestamp: string;
}

export interface PagedRows<T> {
  apiVersion: ReadApiVersion;
  data: T[];
  /** Cursor for the next page (v4) when more rows exist; absent on the last page. */
  cursor?: string;
  /** Legacy pagination meta from the v1 fallback, if that path served the call. */
  meta?: unknown;
}

type Registry = Pick<LangfuseProjectRegistry, "fetchWithFallback"> &
  Partial<Pick<LangfuseProjectRegistry, "maxPages" | "maxRows">>;

/** Default pagination bounds when the registry does not carry config. */
export const DEFAULT_MAX_PAGES = 50;
export const DEFAULT_MAX_ROWS = 5000;

/**
 * Bounds a cursor-paginated read: caps total rows and pages, and stops on an
 * empty page or a cursor that does not advance (defends against an upstream
 * that keeps returning the same cursor, which would otherwise loop forever).
 */
export function paginationBounds(
  registry: Registry,
  requestedRows: number
): { maxRows: number; maxPages: number } {
  return {
    maxRows: Math.max(1, Math.min(requestedRows, registry.maxRows ?? DEFAULT_MAX_ROWS)),
    maxPages: Math.max(1, registry.maxPages ?? DEFAULT_MAX_PAGES),
  };
}

// ---------------------------------------------------------------------------
// Field groups
// ---------------------------------------------------------------------------

/** v2 observation field groups (see Observations API v2 docs). */
export const FIELDS = {
  list: "core,basic,usage,metrics,trace_context",
  traceDetail: "core,basic,time,io,metadata,model,usage,prompt,metrics,trace_context",
  sessionDetail: "core,basic,usage,metrics,trace_context",
  forensics: "core,basic,usage,metrics",
  scan: "core,basic,io",
} as const;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Builds the query string for `GET /api/public/v2/observations`. */
export function buildObservationsQuery(params: {
  range: TimeRange;
  fields?: string;
  limit?: number;
  cursor?: string;
  traceId?: string;
  name?: string;
  type?: string;
  level?: string;
  userId?: string;
  isRootObservation?: boolean;
  filter?: FilterCondition[];
}): string {
  const q = new URLSearchParams({
    fromStartTime: params.range.fromTimestamp,
    toStartTime: params.range.toTimestamp,
  });
  if (params.fields) q.set("fields", params.fields);
  if (params.limit !== undefined) q.set("limit", String(params.limit));
  if (params.cursor) q.set("cursor", params.cursor);
  if (params.traceId) q.set("traceId", params.traceId);
  if (params.name) q.set("name", params.name);
  if (params.type) q.set("type", params.type);
  if (params.level) q.set("level", params.level);
  if (params.userId) q.set("userId", params.userId);
  if (params.isRootObservation !== undefined) {
    q.set("isRootObservation", String(params.isRootObservation));
  }
  if (params.filter && params.filter.length > 0) {
    q.set("filter", JSON.stringify(params.filter));
  }
  return `/api/public/v2/observations?${q.toString()}`;
}

/** Trace-level filters (`name`, `sessionId`, `tags`) as v2 `filter` conditions. */
export function traceFilters(opts: {
  traceName?: string;
  sessionId?: string;
  tags?: string[];
}): FilterCondition[] {
  const filters: FilterCondition[] = [];
  if (opts.traceName) {
    filters.push({ type: "string", column: "traceName", operator: "=", value: opts.traceName });
  }
  if (opts.sessionId) {
    filters.push({ type: "string", column: "sessionId", operator: "=", value: opts.sessionId });
  }
  if (opts.tags && opts.tags.length > 0) {
    filters.push({ type: "arrayOptions", column: "tags", operator: "any of", value: opts.tags });
  }
  return filters;
}

/**
 * Builds a Metrics API v2 query reproducing the removed `GET /metrics/daily`
 * (count, cost and tokens per model per day). `rowLimit` defaults to 1000:
 * the v2 default of 100 rows silently truncates multi-week, multi-model windows.
 */
export function buildDailyMetricsQuery(opts: {
  range: TimeRange;
  traceName?: string;
  userId?: string;
  tags?: string[];
  byModel?: boolean;
  rowLimit?: number;
}): string {
  const filters: FilterCondition[] = [];
  if (opts.traceName) {
    filters.push({ type: "string", column: "traceName", operator: "=", value: opts.traceName });
  }
  if (opts.userId) {
    filters.push({ type: "string", column: "userId", operator: "=", value: opts.userId });
  }
  if (opts.tags && opts.tags.length > 0) {
    filters.push({ type: "arrayOptions", column: "tags", operator: "any of", value: opts.tags });
  }
  return JSON.stringify({
    view: "observations",
    metrics: [
      { measure: "count", aggregation: "count" },
      { measure: "totalCost", aggregation: "sum" },
      { measure: "totalTokens", aggregation: "sum" },
    ],
    dimensions: opts.byModel === false ? [] : [{ field: "providedModelName" }],
    timeDimension: { granularity: "day" },
    filters,
    fromTimestamp: opts.range.fromTimestamp,
    toTimestamp: opts.range.toTimestamp,
    config: { row_limit: opts.rowLimit ?? 1000 },
  });
}

/** Builds the query string for `GET /api/public/v3/scores`. */
export function buildScoresV3Query(params: {
  range: TimeRange;
  name?: string;
  source?: string;
  traceIds?: string[];
  limit?: number;
  cursor?: string;
  fields?: string;
}): string {
  const q = new URLSearchParams({
    fromTimestamp: params.range.fromTimestamp,
    toTimestamp: params.range.toTimestamp,
  });
  if (params.name) q.set("name", params.name);
  if (params.source) q.set("source", params.source);
  if (params.traceIds && params.traceIds.length > 0) q.set("traceId", params.traceIds.join(","));
  if (params.limit !== undefined) q.set("limit", String(Math.min(params.limit, 100)));
  if (params.cursor) q.set("cursor", params.cursor);
  q.set("fields", params.fields ?? "details,subject");
  return `/api/public/v3/scores?${q.toString()}`;
}

/** v2 returns `input`/`output` as raw strings; parse JSON when possible (v1 parity). */
export function parseIo(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || !/^[[{"]/.test(trimmed)) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** Cost of one observation row, from v2 `totalCost` or v1 `calculatedTotalCost`. */
export function rowCost(row: ObservationRow): number {
  return toNumber(row.totalCost ?? row.calculatedTotalCost);
}

/**
 * Maps a v2 (or v1) observation row onto the {@link ObservationLike} shape the
 * governance analyzers expect: v2 exposes token counts as `inputUsage` /
 * `outputUsage` / `totalUsage` + `usageDetails`, v1 as `usage` + `usageDetails`.
 */
export function normalizeObservation(row: ObservationRow): ObservationLike {
  const legacyUsage = (row as { usage?: ObservationLike["usage"] }).usage;
  const details = row.usageDetails ?? null;
  const input = row.inputUsage ?? legacyUsage?.input ?? details?.input ?? null;
  const output = row.outputUsage ?? legacyUsage?.output ?? details?.output ?? null;
  const total = row.totalUsage ?? legacyUsage?.total ?? details?.total ?? null;
  return {
    id: row.id,
    traceId: row.traceId ?? null,
    name: row.name ?? null,
    type: row.type ?? null,
    level: row.level ?? null,
    startTime: row.startTime ?? null,
    endTime: row.endTime ?? null,
    usage: input === null && output === null && total === null ? null : { input, output, total },
    usageDetails: details,
    metadata: row.metadata,
  };
}

/** Wall-clock seconds between the earliest start and latest end of `rows`. */
function spanSeconds(rows: ObservationRow[]): number | null {
  let start = Infinity;
  let end = -Infinity;
  for (const r of rows) {
    const s = r.startTime ? Date.parse(r.startTime) : NaN;
    const e = r.endTime ? Date.parse(r.endTime) : NaN;
    if (!Number.isNaN(s)) start = Math.min(start, s);
    if (!Number.isNaN(e)) end = Math.max(end, e);
    else if (!Number.isNaN(s)) end = Math.max(end, s);
  }
  return Number.isFinite(start) && Number.isFinite(end)
    ? Number(((end - start) / 1000).toFixed(3))
    : null;
}

function pickRoot(rows: ObservationRow[]): ObservationRow | undefined {
  return (
    rows.find((r) => r.isRootObservation === true) ??
    rows.find((r) => r.parentObservationId === null || r.parentObservationId === undefined)
  );
}

function earliest(rows: ObservationRow[]): string | null {
  const times = rows.map((r) => r.startTime).filter((t): t is string => !!t).sort();
  return times[0] ?? null;
}

export interface TraceSummary {
  id: string;
  name: string | null;
  timestamp: string | null;
  userId: string | null;
  sessionId: string | null;
  environment: string | null;
  tags: string[];
  observationCount: number;
  errorCount: number;
  latencySeconds: number | null;
  totalCost: number;
}

/** Groups observation rows by `traceId` into legacy-like trace summaries (newest first). */
export function summarizeTraces(rows: ObservationRow[]): TraceSummary[] {
  const groups = new Map<string, ObservationRow[]>();
  for (const r of rows) {
    if (!r.traceId) continue;
    const list = groups.get(r.traceId) ?? [];
    list.push(r);
    groups.set(r.traceId, list);
  }
  const summaries = Array.from(groups.entries()).map(([traceId, list]) => {
    const root = pickRoot(list);
    const withTraceName = list.find((r) => r.traceName);
    return {
      id: traceId,
      name: withTraceName?.traceName ?? root?.name ?? null,
      timestamp: earliest(list),
      userId: list.find((r) => r.userId)?.userId ?? null,
      sessionId: list.find((r) => r.sessionId)?.sessionId ?? null,
      environment: root?.environment ?? list[0]?.environment ?? null,
      tags: list.find((r) => r.tags && r.tags.length)?.tags ?? [],
      observationCount: list.length,
      errorCount: list.filter((r) => r.level === "ERROR").length,
      latencySeconds:
        list.length === 1 && typeof root?.latency === "number" ? root.latency : spanSeconds(list),
      totalCost: Number(list.reduce((sum, r) => sum + rowCost(r), 0).toFixed(6)),
    };
  });
  return summaries.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
}

/**
 * Rebuilds a legacy-shaped trace (`id`, `name`, `input`, `output`, ...) from all
 * observation rows of one trace. v4 has no trace-level input/output: they come
 * from the root observation.
 */
export function buildTraceFromObservations(traceId: string, rows: ObservationRow[]) {
  const sorted = [...rows].sort((a, b) =>
    String(a.startTime ?? "").localeCompare(String(b.startTime ?? ""))
  );
  const summary = summarizeTraces(sorted)[0];
  const root = pickRoot(sorted);
  return {
    id: traceId,
    name: summary?.name ?? null,
    timestamp: summary?.timestamp ?? null,
    input: parseIo(root?.input),
    output: parseIo(root?.output),
    metadata: root?.metadata,
    userId: summary?.userId ?? null,
    sessionId: summary?.sessionId ?? null,
    environment: summary?.environment ?? null,
    tags: summary?.tags ?? [],
    latency: summary?.latencySeconds ?? null,
    totalCost: summary?.totalCost ?? 0,
    errorCount: summary?.errorCount ?? 0,
    observations: sorted.map((r) => ({
      ...r,
      input: parseIo(r.input),
      output: parseIo(r.output),
    })),
  };
}

/**
 * Input/expected output for a dataset item built from a trace. Langfuse rejects dataset items without
 * an input, and on v4 the root span is often a Temporal `RunWorkflow:*` span with no IO. Falls back to the
 * earliest observation that has an input (GENERATION first), then to a structured failure case.
 */
export function datasetItemFromTrace(trace: ReturnType<typeof buildTraceFromObservations> | Record<string, unknown>): {
  input: unknown;
  expectedOutput: unknown;
  inputSource: "root" | "observation" | "structured-case";
} {
  const t = trace as Record<string, unknown>;
  const obs = (Array.isArray(t.observations) ? t.observations : []) as Record<string, unknown>[];
  const has = (v: unknown) => v !== null && v !== undefined && v !== "";
  if (has(t.input)) return { input: t.input, expectedOutput: has(t.output) ? t.output : undefined, inputSource: "root" };
  const withInput = [
    ...obs.filter((o) => o.type === "GENERATION" && has(o.input)),
    ...obs.filter((o) => o.type !== "GENERATION" && has(o.input)),
  ];
  if (withInput.length > 0) {
    const first = withInput[0];
    return { input: first.input, expectedOutput: has(first.output) ? first.output : undefined, inputSource: "observation" };
  }
  const errors = obs.filter((o) => o.level === "ERROR");
  return {
    input: {
      traceName: t.name ?? null,
      observationCount: obs.length,
      errorCount: errors.length,
      steps: [...new Set(obs.map((o) => String(o.name ?? "")))].filter(Boolean).slice(0, 25),
      errors: errors.slice(0, 10).map((o) => ({
        name: o.name ?? null,
        type: o.type ?? null,
        statusMessage: String(o.statusMessage ?? "").slice(0, 300),
      })),
    },
    expectedOutput: undefined,
    inputSource: "structured-case",
  };
}

export interface SessionSummary {
  id: string;
  traceCount: number;
  observationCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
  userIds: string[];
  environments: string[];
  errorCount: number;
  totalCost: number;
}

/** Groups observation rows by `sessionId` (rows without one are skipped), newest first. */
export function summarizeSessions(rows: ObservationRow[]): SessionSummary[] {
  const groups = new Map<string, ObservationRow[]>();
  for (const r of rows) {
    if (!r.sessionId) continue;
    const list = groups.get(r.sessionId) ?? [];
    list.push(r);
    groups.set(r.sessionId, list);
  }
  return Array.from(groups.entries())
    .map(([id, list]) => {
      const times = list.map((r) => r.startTime).filter((t): t is string => !!t).sort();
      return {
        id,
        traceCount: new Set(list.map((r) => r.traceId)).size,
        observationCount: list.length,
        firstSeen: times[0] ?? null,
        lastSeen: times[times.length - 1] ?? null,
        userIds: [...new Set(list.map((r) => r.userId).filter((u): u is string => !!u))],
        environments: [
          ...new Set(list.map((r) => r.environment).filter((e): e is string => !!e)),
        ],
        errorCount: list.filter((r) => r.level === "ERROR").length,
        totalCost: Number(list.reduce((sum, r) => sum + rowCost(r), 0).toFixed(6)),
      };
    })
    .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
}

/** Chronological per-trace handoff timeline for one session. */
export function buildHandoffTimeline(rows: ObservationRow[]) {
  return summarizeTraces(rows)
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
    .map((t, idx) => ({
      step: idx + 1,
      traceId: t.id,
      name: t.name,
      timestamp: t.timestamp,
      userId: t.userId,
      tags: t.tags,
      observationCount: t.observationCount,
      errorCount: t.errorCount,
      latencySeconds: t.latencySeconds,
      totalCost: t.totalCost,
    }));
}

/** Sums daily cost from Metrics v2 rows (`time_dimension`, `sum_totalCost`). */
export function dailyCostsFromMetricsV2(
  rows: Array<Record<string, unknown>>
): Array<{ date: string; cost: number }> {
  const byDay = new Map<string, number>();
  for (const row of rows) {
    const day = String(row.time_dimension ?? row.date ?? "").slice(0, 10);
    if (!day) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + toNumber(row.sum_totalCost ?? row.totalCost));
  }
  return Array.from(byDay.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, cost]) => ({ date, cost }));
}

// ---------------------------------------------------------------------------
// Fetchers (I/O) - all route through registry.fetchWithFallback
// ---------------------------------------------------------------------------

interface V2Page<T> {
  data?: T[];
  meta?: { cursor?: string | null } & Record<string, unknown>;
}

/**
 * Reads observation rows from `GET /v2/observations`, following the cursor
 * until `maxRows` rows are collected or the last page is reached. If the
 * first page is served by the legacy fallback, its rows are returned as-is
 * (legacy pagination is page-based and handled by the fallback itself).
 */
export async function fetchObservationRows(
  registry: Registry,
  ctx: ProjectContext,
  query: Omit<Parameters<typeof buildObservationsQuery>[0], "limit" | "cursor">,
  opts: {
    maxRows: number;
    pageSize?: number;
    cursor?: string;
    fallback: () => Promise<{ data: ObservationRow[]; meta?: unknown }>;
  }
): Promise<PagedRows<ObservationRow>> {
  const bounds = paginationBounds(registry, opts.maxRows);
  const pageSize = Math.min(opts.pageSize ?? 100, 1000, bounds.maxRows);
  const rows: ObservationRow[] = [];
  let cursor = opts.cursor;
  let first = true;
  let pages = 0;

  while (rows.length < bounds.maxRows && pages < bounds.maxPages) {
    pages += 1;
    const path = buildObservationsQuery({
      ...query,
      limit: Math.min(pageSize, bounds.maxRows - rows.length),
      cursor,
    });
    const page = await registry.fetchWithFallback<V2Page<ObservationRow>>(
      ctx,
      path,
      first
        ? async () => {
            const legacy = await opts.fallback();
            return { data: legacy.data, meta: legacy.meta as V2Page<ObservationRow>["meta"] };
          }
        : () => Promise.reject(new Error("v1 fallback is not available past the first page")),
      "v2"
    );
    if (page.apiVersion === "v1-fallback") {
      return { apiVersion: "v1-fallback", data: page.data.data ?? [], meta: page.data.meta };
    }
    first = false;
    const batch = page.data.data ?? [];
    rows.push(...batch);
    const next = page.data.meta?.cursor ?? undefined;
    const stalled = next !== undefined && next === cursor;
    cursor = next;
    if (!cursor || batch.length === 0 || stalled) break;
  }
  return { apiVersion: "v2", data: rows, cursor };
}

/** Reads scores from `GET /v3/scores` (cursor-paginated, max 100 per page). */
export async function fetchScores(
  registry: Registry,
  ctx: ProjectContext,
  query: Omit<Parameters<typeof buildScoresV3Query>[0], "limit" | "cursor">,
  opts: {
    maxRows: number;
    cursor?: string;
    fallback: () => Promise<{ data: Array<Record<string, unknown>>; meta?: unknown }>;
  }
): Promise<PagedRows<Record<string, unknown>>> {
  const bounds = paginationBounds(registry, opts.maxRows);
  const rows: Array<Record<string, unknown>> = [];
  let cursor = opts.cursor;
  let first = true;
  let pages = 0;
  while (rows.length < bounds.maxRows && pages < bounds.maxPages) {
    pages += 1;
    const path = buildScoresV3Query({
      ...query,
      limit: Math.min(100, bounds.maxRows - rows.length),
      cursor,
    });
    const page = await registry.fetchWithFallback<V2Page<Record<string, unknown>>>(
      ctx,
      path,
      first
        ? async () => {
            const legacy = await opts.fallback();
            return { data: legacy.data, meta: legacy.meta as V2Page<Record<string, unknown>>["meta"] };
          }
        : () => Promise.reject(new Error("v1 fallback is not available past the first page")),
      "v3"
    );
    if (page.apiVersion === "v1-fallback") {
      return { apiVersion: "v1-fallback", data: page.data.data ?? [], meta: page.data.meta };
    }
    first = false;
    const batch = page.data.data ?? [];
    rows.push(...batch);
    const next = page.data.meta?.cursor ?? undefined;
    const stalled = next !== undefined && next === cursor;
    cursor = next;
    if (!cursor || batch.length === 0 || stalled) break;
  }
  return { apiVersion: "v3", data: rows, cursor };
}

/**
 * Fetches one trace as a legacy-shaped object: v4 reads every observation of
 * the trace from `GET /v2/observations?traceId=...`; v3 falls back to the SDK.
 * v2 observation queries must be time-bounded, so a lookback window is used.
 */
export async function fetchTrace(
  registry: Registry,
  ctx: ProjectContext,
  traceId: string,
  range: TimeRange,
  maxObservations = 1000
): Promise<{ apiVersion: ReadApiVersion; trace: Record<string, unknown> }> {
  let legacyTrace: Record<string, unknown> | undefined;
  const res = await fetchObservationRows(
    registry,
    ctx,
    { range, traceId, fields: FIELDS.traceDetail },
    {
      maxRows: maxObservations,
      pageSize: 500,
      fallback: async () => {
        legacyTrace = (await ctx.api.traceGet(traceId)) as unknown as Record<string, unknown>;
        return { data: [] };
      },
    }
  );
  if (res.apiVersion === "v1-fallback") {
    return { apiVersion: res.apiVersion, trace: legacyTrace ?? {} };
  }
  if (res.data.length === 0) {
    throw new Error(
      `Trace '${traceId}' has no observations between ${range.fromTimestamp} and ${range.toTimestamp}. Widen the time window (fromTimestamp/toTimestamp) if the trace is older.`
    );
  }
  return {
    apiVersion: res.apiVersion,
    trace: {
      ...buildTraceFromObservations(traceId, res.data),
      truncated: res.cursor ? true : undefined,
    },
  };
}

/** Fetches all observations of one session (v4) or the legacy session object (v3). */
export async function fetchSession(
  registry: Registry,
  ctx: ProjectContext,
  sessionId: string,
  range: TimeRange,
  maxObservations = 2000
): Promise<
  | { apiVersion: "v1-fallback"; legacy: Record<string, unknown> }
  | { apiVersion: ReadApiVersion; rows: ObservationRow[]; truncated: boolean }
> {
  let legacy: Record<string, unknown> | undefined;
  const res = await fetchObservationRows(
    registry,
    ctx,
    { range, fields: FIELDS.sessionDetail, filter: traceFilters({ sessionId }) },
    {
      maxRows: maxObservations,
      pageSize: 1000,
      fallback: async () => {
        legacy = (await ctx.api.sessionsGet(sessionId)) as unknown as Record<string, unknown>;
        return { data: [] };
      },
    }
  );
  if (res.apiVersion === "v1-fallback") {
    return { apiVersion: "v1-fallback", legacy: legacy ?? {} };
  }
  return { apiVersion: res.apiVersion, rows: res.data, truncated: !!res.cursor };
}

/** The trace a v3 score belongs to: a trace subject is its own ID, others name their trace. */
export function scoredTraceId(score: Record<string, unknown>): string | undefined {
  const subject = score.subject as { kind?: string; id?: string; traceId?: string } | undefined;
  const id = subject?.traceId ?? (subject?.kind === "trace" ? subject.id : undefined) ?? score.traceId;
  return typeof id === "string" ? id : undefined;
}

export interface Rollup {
  observationCount: number;
  errorCount: number;
  totalCost: number;
}

const OBSERVATION_LEVELS = 4; // DEBUG, DEFAULT, WARNING, ERROR

/**
 * Totals over every observation of the given traces or sessions, from Metrics
 * API v2. Lists read only root observations, whose own cost and level say
 * nothing about their children. Never throws: `error` says why totals are missing.
 */
export async function fetchRollups(
  registry: Registry,
  ctx: ProjectContext,
  dimension: "traceId" | "sessionId",
  ids: string[],
  range: TimeRange
): Promise<{ rollups: Map<string, Rollup>; error?: string }> {
  const rollups = new Map<string, Rollup>();
  if (ids.length === 0) return { rollups };
  const query = JSON.stringify({
    view: "observations",
    dimensions: [{ field: dimension }, { field: "level" }],
    metrics: [
      { measure: "count", aggregation: "count" },
      { measure: "totalCost", aggregation: "sum" },
    ],
    filters: [{ column: dimension, operator: "any of", value: ids, type: "stringOptions" }],
    // Langfuse refuses to group by an ID without a descending sort and a row limit.
    orderBy: [{ field: "count_count", direction: "desc" }],
    fromTimestamp: range.fromTimestamp,
    toTimestamp: range.toTimestamp,
    config: { row_limit: Math.min(ids.length * OBSERVATION_LEVELS, 1000) },
  });
  try {
    const res = await registry.fetchWithFallback<{ data?: Array<Record<string, unknown>> }>(
      ctx,
      `/api/public/v2/metrics?query=${encodeURIComponent(query)}`,
      () => Promise.reject(new Error("Metrics API v2 is not available")),
      "v2"
    );
    for (const row of res.data.data ?? []) {
      const id = row[dimension];
      if (typeof id !== "string") continue;
      const sum = rollups.get(id) ?? { observationCount: 0, errorCount: 0, totalCost: 0 };
      const count = toNumber(row.count_count);
      sum.observationCount += count;
      if (row.level === "ERROR") sum.errorCount += count;
      sum.totalCost = Number((sum.totalCost + toNumber(row.sum_totalCost)).toFixed(6));
      rollups.set(id, sum);
    }
    return { rollups };
  } catch (error) {
    return { rollups, error: redactSecrets(describeErrorSync(error)).slice(0, 300) };
  }
}

const NO_TOTALS = { observationCount: null, errorCount: null, totalCost: null };

/** Puts whole-trace (or whole-session) totals on list rows; null, never 0, when they are unknown. */
export async function withRollups<T extends { id: string }>(
  registry: Registry,
  ctx: ProjectContext,
  dimension: "traceId" | "sessionId",
  rows: T[],
  range: TimeRange
) {
  const { rollups, error } = await fetchRollups(registry, ctx, dimension, rows.map((r) => r.id), range);
  return {
    data: rows.map((r) => ({ ...r, ...(rollups.get(r.id) ?? NO_TOTALS) })),
    ...(error ? { warning: `Counts and cost are unavailable: ${error}` } : {}),
  };
}

/** Drops empty columns (null, "", {}) from a v2 row; most of its 48 columns are empty. */
export function compactRow(row: ObservationRow): ObservationRow {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([, v]) =>
        v !== null &&
        v !== undefined &&
        v !== "" &&
        !(typeof v === "object" && Object.keys(v).length === 0)
    )
  );
}

/** Whether the server has the Experiments API (Langfuse v4). */
export async function supportsExperiments(
  registry: Registry,
  ctx: ProjectContext,
  datasetId: string
): Promise<boolean> {
  const q = new URLSearchParams({ datasetId, fromStartTime: new Date().toISOString(), limit: "1" });
  const res = await registry.fetchWithFallback(
    ctx,
    `/api/public/experiments?${q.toString()}`,
    async () => null,
    "experiments"
  );
  return res.apiVersion !== "v1-fallback";
}

/**
 * Lists experiments (formerly "dataset runs") for a dataset: resolves the
 * dataset ID via `GET /v2/datasets/{name}`, then `GET /experiments`.
 */
export async function fetchExperiments(
  registry: Registry,
  ctx: ProjectContext,
  datasetName: string,
  opts: {
    fromStartTime: string;
    limit: number;
    cursor?: string;
    fallback: () => Promise<unknown>;
  }
): Promise<{ apiVersion: ReadApiVersion; datasetId?: string; data: unknown }> {
  const dataset = await registry.fetchWithFallback<{ id?: string } | { __legacy: unknown }>(
    ctx,
    `/api/public/v2/datasets/${encodeURIComponent(datasetName)}`,
    async () => ({ __legacy: await opts.fallback() }),
    "v2"
  );
  if (dataset.apiVersion === "v1-fallback") {
    return { apiVersion: "v1-fallback", data: (dataset.data as { __legacy: unknown }).__legacy };
  }
  const datasetId = (dataset.data as { id?: string }).id;
  if (!datasetId) {
    throw new Error(`Dataset '${datasetName}' resolved without an id.`);
  }
  const q = new URLSearchParams({
    datasetId,
    fromStartTime: opts.fromStartTime,
    limit: String(Math.min(opts.limit, 100)),
    fields: "core,scores",
  });
  if (opts.cursor) q.set("cursor", opts.cursor);
  const res = await registry.fetchWithFallback(
    ctx,
    `/api/public/experiments?${q.toString()}`,
    async () => opts.fallback(),
    "experiments"
  );
  return { apiVersion: res.apiVersion, datasetId, data: res.data };
}
