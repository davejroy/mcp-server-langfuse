# Langfuse Adoption Guide: what to turn on, what to skip

Langfuse does a lot. Most teams turn on a small part of it, then stall because the
docs describe everything and nothing says what *they* need. This guide fixes that.
Pick your profile, walk the capability areas in order, and for each one you get a
plain answer: do it now, do it later, or skip it.

This is the human-readable half of the Langfuse Adoption Advisor. The machine half
(an MCP tool that reads your project and fills this checklist in for you) is
specified in `docs/specs/adoption-advisor/SPEC.md`. Until it ships,
`audit-langfuse-health` covers checks 1, 2, 4 and 5 below.

Terms are defined in `GLOSSARY.md`. Official docs are linked where we verified the
URL on 2026-12-18. Where we did not, we name the docs search term instead.

## Step 0: pick a profile

| Profile | You are | Your goal |
| --- | --- | --- |
| **Solo builder** | One person, one app, pre-launch or small traffic | See what the model did, fix prompts fast, know what it costs. |
| **Team in production** | Several engineers, real users, on-call | Debug incidents, stop regressions, control spend, improve quality with data. |
| **Governed** | Regulated data, audits, multiple teams or tenants | Everything above, plus access control, retention, PII hygiene, evidence. |

Every area below has a row per profile. **Now** means do it this week. **Later** means
after the Now items are stable. **Skip** means it will not pay back for you yet.

## The eight capability areas

### 1. Tracing basics

What it is: every request to your app becomes a trace with nested observations
(spans, generations, tool calls). Docs: https://langfuse.com/docs/observability/overview

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Now | SDK or OpenTelemetry integration installed. Traces arrive within a minute of a request. Generations carry model name and token usage. |
| Team in production | Now | Same, plus every trace has `userId`, `sessionId`, an `environment` and a `release` or version. |
| Governed | Now | Same, plus input/output masking configured in the SDK before data leaves your process. |

You are done when: the last 50 traces all have a model name and usage on their
generations, and (team/governed) fewer than 10 percent lack `userId` or `sessionId`.

Common mistake: instrumenting only the LLM call. Wrap the whole request so retrieval,
tool calls and post-processing show up as children.

### 2. Trace metadata: users, sessions, tags, environments, releases

What it is: the attributes that let you filter, group and attribute cost.
Docs search terms: "sessions", "users", "tags", "environments", "releases".

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Later | Tags for the feature or pipeline a trace belongs to. |
| Team in production | Now | `userId`, `sessionId`, `environment` (prod, staging, dev), `release`, and tags per feature. |
| Governed | Now | All of the above, and `userId` is a pseudonymous ID, never an email or name. |

You are done when: you can answer "what did user X see in session Y on release Z"
from the UI without reading logs.

### 3. Cost and usage

What it is: Langfuse computes cost per generation from model definitions and the
usage your SDK reports. Docs search terms: "model definitions", "usage and cost".

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Now | Built-in model definitions cover your models. Daily cost shows in the dashboard. |
| Team in production | Now | Custom model definitions for any self-hosted or gateway model, so cost is never null. A weekly look at spend by tag or user. |
| Governed | Now | Same, plus cost attributed per tenant or team through tags or metadata. |

You are done when: zero generations in the last day have a null cost for a model you
actually use. This server's `get-daily-metrics` and `forecast-spend-burn-rate` show
the trend and flag spikes.

### 4. Prompt management

What it is: prompts live in Langfuse, versioned and labeled; your code fetches by
label so a prompt change does not need a deploy.
Docs: https://langfuse.com/docs/prompt-management/overview

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Now | Your main prompts are in Langfuse with a `production` label. Code fetches by label with caching. |
| Team in production | Now | Same, plus `staging` labels, prompts linked to the generations that used them, and a rollback habit (promote the previous version's label). |
| Governed | Now | Same, plus write access to the `production` label limited to a few people or an approval flow. |

You are done when: every prompt has a `production` label and every production
generation is linked to a prompt version. This server's `diff-prompt-versions` and
`promote-prompt-label` (with `MCP_PROTECTED_LABELS`) do the review and rollback.

Skip for now: prompt folders, placeholders and chat-prompt templating until you have
more than a handful of prompts.

### 5. Scores and evaluation

What it is: a score is a number, category or boolean attached to a trace or
observation. Scores come from users (thumbs), code, LLM-as-a-judge, or humans in an
annotation queue. Docs: https://langfuse.com/docs/evaluation/overview

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Later | One score config (for example `user_feedback`, boolean). Thumbs up/down wired from the UI. |
| Team in production | Now | Score configs for every score you emit. One LLM-as-a-judge evaluator on a sampled share of production traces. One quality score you watch weekly. |
| Governed | Now | Same, plus an annotation queue where humans grade a sample, and `audit-evaluator-drift` to check the judge against the humans. |

You are done when: a meaningful share of recent traces carry at least one score,
and every score name has a score config.

Skip for now: more than two or three evaluators. Each one costs model calls. Add one
only when it would change a decision.

### 6. Datasets and experiments

What it is: a dataset is a set of inputs with expected outputs. An experiment runs
a prompt or model version over it and records scores, so you catch regressions
before users do. Docs: https://langfuse.com/docs/evaluation/experiments/datasets

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Later | Skip until you have changed a prompt and broken something once. Then build a 20-item dataset from real traces. |
| Team in production | Now | A regression dataset of 50 to 200 items built from production traces (good and bad). An experiment runs on every prompt change. |
| Governed | Now | Same, plus the experiment result is recorded as evidence before a `production` label moves. |

You are done when: a prompt change has been blocked or reverted at least once by an
experiment. This server's `promote-trace-to-dataset` builds the dataset from real
traces; `run-dataset-experiment` runs it through a self-hosted AI Gateway.

### 7. Dashboards, metrics and alerts

What it is: saved views of cost, latency, quality and volume, and notifications
when they move. Docs search terms: "dashboards", "metrics API", "alerts".

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Skip | The default home dashboard is enough. |
| Team in production | Later | One custom dashboard per product surface: volume, p95 latency, error rate, cost, main quality score. One alert on error rate or cost. |
| Governed | Now | Same, plus a dashboard per tenant or team for chargeback. |

The built-in Langfuse MCP server has the dashboard, widget and alert tools. This
server does not duplicate them.

### 8. Access, retention and data hygiene

What it is: who can see and change what, how long data lives, and whether
sensitive data ever lands in Langfuse. Docs search terms: "RBAC", "API keys",
"data retention", "masking", "sampling".

| Profile | Verdict | Minimum bar |
| --- | --- | --- |
| Solo builder | Later | Separate API keys per environment. Never commit a secret key. |
| Team in production | Now | Project per environment or a strict `environment` attribute. Read-only keys for agents and dashboards. Sampling if volume is high. |
| Governed | Now | SSO and role-based access. Retention set to policy. Masking in the SDK. A periodic PII scan (`scan-traces-for-policy-violations`). Audit trail of agent writes (this server's audit chain). |

You are done when: an agent or dashboard cannot write to production with the key it
holds, and the PII scan comes back clean for a week.

## Order of operations, by profile

Solo builder: 1, 3, 4. Then 5 and 6 when something breaks. Skip 7. Do 8 before
you add a second person.

Team in production: 1, 2, 3, 4, 8 in the first two weeks. Then 5 and 6. Then 7.

Governed: 1, 2, 8 first, because retention and masking are hard to fix after data
lands. Then 3, 4, 5, 6, 7.

## Where this server stops and the built-in server starts

This guide and the Adoption Advisor tell you **what** to do next and **why**, and
check whether you did it. They do not try to be the hands for every object type.
Where a built-in Langfuse MCP tool exists for the action (create an evaluator, add a
dataset item, build a dashboard widget, set an alert), the plan points at that tool
by name. Where this server has the safer or more specific tool (promote a label with
guard rails, diff versions, promote a trace into a dataset, run an experiment through
your gateway, scan for PII, audit the judge), it points at that. See
`docs/COMPARISON.md`.

Bottom line: pick a profile, finish the Now rows, and let the Advisor tell you when
to move to Later.
