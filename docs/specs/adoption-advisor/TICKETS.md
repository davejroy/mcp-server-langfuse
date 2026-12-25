# Tickets: Langfuse Adoption Advisor

Each ticket fits one fresh agent session. Build in order; T2 to T5 can run in
parallel after T1. Terms: `GLOSSARY.md`. Spec: `SPEC.md` in this folder.

## T1: Advisor core module and types

- Goal: `src/adoption/` with `types.ts` (Profile, Verdict, Check, Recommendation, AdoptionReport), `verdicts.ts` (guide verdict table per profile and the verdict rules), `thresholds.ts` (one table), `report.ts` (assemble report, cap sample IDs at 10, compute completion).
- Files: new `src/adoption/*.ts`, `test/adoption-verdicts.test.ts`.
- Acceptance: spec tests 2, 3, 4 pass with synthetic checks. No API calls in this ticket.
- Depends on: nothing.

## T2: Tracing, metadata and cost checks

- Goal: implement checks `tracing.*`, `metadata.*`, `cost.model_definitions_cover_models` as pure functions over rows fetched through existing readers in `src/v4-read.ts` (root observations, generations) and a new `models` reader.
- Files: `src/adoption/checks/tracing.ts`, `metadata.ts`, `cost.ts`; `test/adoption-checks-tracing.test.ts` with mocked HTTP like `test/v4-read.test.ts`.
- Acceptance: spec test 1 for each check. `metadata.user_id_not_pii` never emits a raw value.
- Depends on: T1.

## T3: Prompts, scores, datasets checks

- Goal: checks `prompts.*`, `scores.*`, `datasets.*` over `v3/prompts`, `score-configs`, `v3/scores`, `v2/evaluators`, `annotation-queues`, `v2/datasets`, `experiments` (fallback: dataset runs).
- Files: `src/adoption/checks/prompts.ts`, `scores.ts`, `datasets.ts`; tests.
- Acceptance: spec test 1 per check; a 404 on `v2/evaluators` yields `unknown`.
- Depends on: T1.

## T4: Dashboards and access checks

- Goal: `dashboards.custom_exists` over `unstable/dashboards` (404 safe), `access.multiple_api_keys` over `projects/{id}/apiKeys`, `access.pii_scan_clean` reusing the `scan-traces-for-policy-violations` scanner, `access.retention_configured` (`unknown` if the field is absent).
- Files: `src/adoption/checks/dashboards.ts`, `access.ts`; tests.
- Acceptance: spec tests 1 and 6.
- Depends on: T1.

## T5: Recommendations catalog

- Goal: `src/adoption/recommendations.ts`: for every check id, the action sentence and the `how` block (built-in tool name, this-server tool name, UI location, verified docs URL or none), plus effort. Pure data.
- Files: `src/adoption/recommendations.ts`, `test/adoption-recommendations.test.ts` (every check id has an entry; no URL that is not in the verified list).
- Acceptance: lookup is total over check ids; test fails if a check is added without a recommendation.
- Depends on: T1.

## T6: Tool, prompt and resource registration

- Goal: register `audit-langfuse-adoption` (read, `profile` required), MCP prompt `langfuse-adoption-plan`, resource `langfuse://adoption/guide` (guide bundled by copying the Markdown at build time or importing as a string). Add `seeAlso` to `audit-langfuse-health`.
- Files: `src/server.ts`, `src/adoption/index.ts`, build script change if needed, `test/adoption-tool.test.ts`.
- Acceptance: spec tests 5, 7, 9.
- Depends on: T1 to T5.

## T7: Docs and release notes

- Goal: README tool catalog (31 tools), `docs/COMPARISON.md` Advisor row from planned to shipped, `CHANGELOG.md` entry, guide cross-links, `.env.example` unchanged (no new variables).
- Files: `README.md`, `docs/COMPARISON.md`, `CHANGELOG.md`.
- Acceptance: spec test 8; `grep -c registerTool src/server.ts` matches the README count.
- Depends on: T6.

## T8: Retro

- Goal: after the build, note what the agent misunderstood, which glossary terms were missing, and which spec lines were ambiguous. Update `GLOSSARY.md` and this spec.
- Depends on: T7.

Bottom line: eight tickets, one deep module (`src/adoption/`) behind one tool, no writes, no new env vars.
