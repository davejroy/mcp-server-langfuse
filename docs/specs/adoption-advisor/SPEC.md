# SPEC: Langfuse Adoption Advisor

Status: draft for review, 2026-12-18. Nothing here is built yet.
Terms: `GLOSSARY.md`. Human checklist: `docs/LANGFUSE-ADOPTION-GUIDE.md`.
Items marked **ASSUMED** are my picks where the owner has not decided. Each has
an open question at the end.

## Goal

One sentence: given a Langfuse project and a profile, tell the user which Langfuse
capabilities to turn on now, which to defer, which to skip, and exactly how to do
the next one, with evidence from the project itself.

## Users

- Primary: a developer or ops owner who has Langfuse running (cloud or self-hosted) and does not know what to set up next. **ASSUMED**: they talk to an agent (Claude Desktop, Claude Code, Codex, ChatGPT) that has this server attached.
- Secondary: an agent acting on their behalf that needs a machine-readable plan.
- Tertiary: a reader of the repository who only wants the guide. The Markdown guide serves them without running anything.

## Scope

In scope, version 1:

1. A read tool `audit-langfuse-adoption` that runs the checks for a profile and returns an adoption report.
2. An MCP prompt `langfuse-adoption-plan` that wraps the report in instructions for the agent: explain the top three recommendations, name the tool to use for each, ask before any write.
3. An MCP resource `langfuse://adoption/guide` that serves `docs/LANGFUSE-ADOPTION-GUIDE.md` so an agent can quote the human guide.
4. `audit-langfuse-health` keeps working and becomes a thin alias over the Advisor's checks for the `team` profile, so nothing breaks for existing users. **ASSUMED**.

Non-goals, version 1:

- No writes. The Advisor never changes Langfuse. Recommendations name tools; the agent or human runs them.
- No duplication of built-in server CRUD. Where a built-in tool performs the action, the recommendation names it (for example `createEvaluator`, `upsertDatasetItem`, `createScoreConfig`).
- No LLM calls inside the tool. Checks are deterministic over API data.
- No persistence of reports. **ASSUMED**: the caller keeps them.
- No scoring of code quality or of the application itself.

## Data model

```ts
type Profile = "solo" | "team" | "governed";
type Verdict = "now" | "later" | "skip" | "done";
type CheckResult = "pass" | "warn" | "fail" | "unknown";

interface Check {
  id: string;                 // e.g. "tracing.generations_have_usage"
  area: AreaId;               // one of the eight areas
  title: string;
  result: CheckResult;
  evidence: Record<string, number | string | string[]>; // counts and sample IDs
  appliesTo: Profile[];       // which profiles this check is scored for
}

interface Recommendation {
  rank: number;               // 1 = do first
  checkId: string;
  action: string;             // one sentence, imperative
  how: {
    builtInTool?: string;     // name on the built-in server, e.g. "createScoreConfig"
    thisServerTool?: string;  // e.g. "promote-prompt-label"
    ui?: string;              // where in the Langfuse UI
    docs?: string;            // URL, only if verified
  };
  effort: "minutes" | "hours" | "days";
}

interface AdoptionReport {
  project: string;
  baseUrl: string;
  profile: Profile;
  lookbackHours: number;
  sampleSize: number;         // traces sampled
  areas: { id: AreaId; verdict: Verdict; checks: Check[] }[];
  recommendations: Recommendation[];
  completion: { now: { done: number; total: number } }; // the only summary number
  dataSourceErrors: { source: string; error: string }[];
  generatedAt: string;        // ISO
}
```

Area IDs: `tracing`, `metadata`, `cost`, `prompts`, `scores`, `datasets`, `dashboards`, `access`.

## Checks, version 1

Each check lists the public API it reads. Paths verified against the Langfuse
OpenAPI document (version 4) on 2026-12-18. Where the current code already has a
reader (`src/v4-read.ts`, `src/langfuse-client.ts`), reuse it.

| Check id | Reads | Pass when | Profiles |
| --- | --- | --- | --- |
| `tracing.traces_recent` | `GET /api/public/traces` (or v2 observations root rows) | at least 1 trace in lookback | all |
| `tracing.generations_have_usage` | `GET /api/public/v2/observations?type=GENERATION` | 95% of sampled generations have model and usage | all |
| `tracing.generations_have_cost` | same | 95% have non-null cost | all |
| `metadata.user_id_coverage` | sampled traces | 90% have `userId` | team, governed |
| `metadata.session_id_coverage` | sampled traces | 90% have `sessionId` | team, governed |
| `metadata.environment_set` | sampled traces | 90% have a non-default `environment` | team, governed |
| `metadata.release_set` | sampled traces | 90% have `release` or `version` | team, governed |
| `metadata.tags_present` | sampled traces | 50% have at least one tag | all |
| `metadata.user_id_not_pii` | sampled `userId` values | none match an email pattern | governed |
| `cost.model_definitions_cover_models` | `GET /api/public/models` and sampled generation model names | every model name seen has a definition or a built-in match | all |
| `prompts.exist` | `GET /api/public/v3/prompts` | at least 1 prompt | all |
| `prompts.production_label` | same | every prompt has a `production` label | all |
| `prompts.linked_to_generations` | sampled generations | 80% of generations reference a prompt (`promptName` / `promptVersion`) | team, governed |
| `scores.configs_exist` | `GET /api/public/score-configs` | at least 1 config | solo later; team, governed now |
| `scores.names_have_configs` | `GET /api/public/v3/scores` names vs configs | every score name has a config | team, governed |
| `scores.trace_coverage` | scores in lookback vs sampled traces | 20% of traces have a score | team, governed |
| `scores.evaluator_exists` | `GET /api/public/v2/evaluators` | at least 1 evaluator | team, governed |
| `scores.annotation_queue_exists` | `GET /api/public/annotation-queues` | at least 1 queue | governed |
| `datasets.exist` | `GET /api/public/v2/datasets` | at least 1 dataset with 20+ items | team, governed |
| `datasets.recent_experiment` | `GET /api/public/experiments` or dataset runs | at least 1 run in 30 days | team, governed |
| `dashboards.custom_exists` | `GET /api/public/unstable/dashboards` | at least 1 custom dashboard | governed (team: later) |
| `access.multiple_api_keys` | `GET /api/public/projects/{id}/apiKeys` | more than 1 key (separation of duties) | team, governed |
| `access.pii_scan_clean` | reuse `scan-traces-for-policy-violations` logic on the sample | zero hits | governed |
| `access.retention_configured` | project settings via `GET /api/public/projects` | retention days set | governed, **ASSUMED** the field is exposed; mark `unknown` if not |

Rules:

- A failed API read makes the check `unknown` and adds a data-source error. Never report `fail` on missing data.
- Sample size defaults to 100 traces, capped by `MCP_MAX_ROWS`. The report says the sample size.
- Thresholds above are **ASSUMED** starting values and live in one table in code so they can be tuned without touching checks.
- `unstable` endpoints (dashboards) are wrapped so a 404 yields `unknown`, not an error.

## Verdict rules

1. Start from the guide's verdict table for the profile (`now` / `later` / `skip`).
2. If an area's verdict is `now` and all its applicable checks pass, the verdict becomes `done`.
3. Recommendations are generated only for checks in `now` areas that are `fail` or `warn`, ordered by area order for the profile, then by check order. `later` areas produce at most one recommendation each, ranked after all `now` items. `skip` areas produce none.
4. Completion is `done now-checks / total now-checks`. No other score.

## Interfaces

Tool:

```
audit-langfuse-adoption (read)
  profile: "solo" | "team" | "governed"      required, no default
  project?: string
  lookbackHours?: 1..168, default 24
  sampleSize?: 10..500, default 100
  areas?: AreaId[]                            default all
-> AdoptionReport (JSON) wrapped like other tools, marked untrusted where it carries Langfuse text
```

Prompt:

```
langfuse-adoption-plan
  profile (required), project?, focusArea?
-> system + user messages: "Run audit-langfuse-adoption with these arguments. Present the top 3 recommendations
   as: what, why (cite the check and evidence), how (name the exact tool). Do not run write tools. Ask before
   any change. If dataSourceErrors is non-empty, say which numbers are incomplete."
```

Resource:

```
langfuse://adoption/guide        -> text/markdown, the guide file bundled at build time
```

Compatibility: `audit-langfuse-health` stays registered with its current schema and
returns its current shape plus a `seeAlso: "audit-langfuse-adoption"` field. **ASSUMED**.

## Security notes

- Read-only. Registered with `readOnlyHint: true`; removed by nothing (it is safe in `MCP_READ_ONLY`).
- Obeys `MCP_ENABLED_TOOLS`, rate limits, per-tool timeout, upstream concurrency caps and response-size caps like every other tool. The report is bounded: sample IDs capped at 10 per check.
- `metadata.user_id_not_pii` reports counts and at most 3 redacted examples (first 2 chars, then `***`), never raw values.
- `access.pii_scan_clean` reuses the existing redaction so secrets never appear in the report.
- API key listing exposes key display IDs only; secret values are never returned by the API and never requested.
- Audit chain records the call like any other tool call.
- No new environment variables. **ASSUMED**: thresholds are not configurable in v1.

## Acceptance tests

1. Unit: each check has a test with a fixture that passes, one that fails, one where the read errors and the result is `unknown` with a data-source error.
2. Unit: verdict rules: `now` + all pass becomes `done`; `skip` areas yield no recommendations; `later` areas yield at most one.
3. Unit: `profile` missing is a schema error (no silent default).
4. Unit: report size stays under `MCP_MAX_RESPONSE_CHARS` with 500 sampled traces and every check failing.
5. Integration (mocked HTTP, like `test/v4-read.test.ts`): `solo` profile on a project with traces but no prompts returns verdicts `tracing: done`, `prompts: now`, and recommendation 1 names `createTextPrompt` (built-in) and `create-prompt` (this server).
6. Integration: a 404 from `unstable/dashboards` yields `dashboards` checks `unknown`, no exception, report still returned.
7. Contract: `audit-langfuse-health` output is unchanged except for the added `seeAlso`.
8. Docs: `README.md` tool count and catalog updated; `docs/COMPARISON.md` moves the Advisor from "planned" to shipped; `CHANGELOG.md` entry under the next minor.
9. Security: `MCP_READ_ONLY=true` still lists the tool; `MCP_ENABLED_TOOLS` without it hides it; a report never contains a string matching the secret-key pattern.

## Open questions for the owner

1. Profiles: are `solo`, `team`, `governed` the right three, and should `profile` be required (my pick: yes, required, because a wrong default gives confident wrong advice)?
2. Should `audit-langfuse-health` be folded into the Advisor (my pick) or left untouched as a separate tool?
3. Should the Advisor recommend built-in server tools by name even when the user may not have the built-in server attached (my pick: yes, and say "if attached", because the point is to not duplicate them)?
4. Should thresholds be configurable in v1 (my pick: no, one table in code, tune after real use)?
5. Should the report include the guide's "skip" reasoning text, or just the verdict (my pick: verdict plus one line of reason)?
6. Is `governed` the right name, or do you want `regulated`?

Bottom line: a read-only tool that fills in the Adoption Guide from the project's own data and hands back a ranked, tool-named plan; the built-in server stays the hands.
