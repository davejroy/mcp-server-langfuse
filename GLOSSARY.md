# Glossary

Terms used in this repository's docs, spec, code and tickets. One meaning each.
When a term here conflicts with everyday usage, this file wins.

## Langfuse objects

- **Trace**: one end-to-end request through your application as recorded in Langfuse. Not: a single LLM call (that is a generation).
- **Observation**: a node inside a trace: a span, a generation, an event, a tool call. Not: a log line.
- **Generation**: an observation that represents one model call, with model name, usage and cost. Not: the model's text alone.
- **Session**: a group of traces sharing a `sessionId`, usually one conversation. Not: an HTTP session.
- **User**: the `userId` attribute on a trace. Should be a pseudonymous ID. Not: a Langfuse account.
- **Environment**: the `environment` attribute (prod, staging, dev). Not: a Langfuse project.
- **Release**: the version string of your application attached to a trace. Not: a prompt version.
- **Tag**: a free-form label on a trace used for filtering. Not: a score.
- **Prompt**: a named, versioned template stored in Langfuse. Not: the text sent to a model at runtime (that is a compiled prompt).
- **Prompt label**: a movable pointer (for example `production`, `staging`) to one prompt version. Not: a tag.
- **Skill**: a prompt tagged as a skill and read by agents for progressive disclosure. Not: a Claude Code skill file.
- **Score**: a numeric, categorical or boolean value attached to a trace or observation. Not: a metric.
- **Score config**: the schema for a score name (type, range, categories). Not: a score.
- **Evaluator**: an LLM-as-a-judge or code definition that produces scores automatically. Not: a human annotator.
- **Annotation queue**: a Langfuse work list where humans score sampled traces. Not: a dataset.
- **Dataset**: a set of items (input, expected output, metadata) used for experiments. Not: a table of traces.
- **Experiment**: one run of a prompt or model version over a dataset, with scores. Not: an A/B test on live users.
- **Model definition**: the pricing and tokenizer entry Langfuse uses to compute cost. Not: an LLM connection.
- **Project**: the Langfuse tenant that owns traces, prompts and keys. Not: an environment.

## MCP terms

- **Built-in server**: the MCP server Langfuse ships at `/api/public/mcp`. Not: this repository.
- **This server**: `@davejroy/mcp-server-langfuse`, the open-source complement in this repository. Not: a fork that tracks upstream (upstream is archived).
- **Toolset**: a named group of built-in server tools selected with `?toolsets=`. A context filter, not a security boundary.
- **Read tool**: a tool annotated `readOnlyHint: true` that changes nothing in Langfuse. **Write tool**: one that creates or changes a Langfuse object.
- **Approval token**: a single-use HMAC token a human mints out of band to let one write tool run once. Not: the Bearer token.
- **Audit chain**: this server's hash-chained log of tool calls. Not: Langfuse's own logs.

## Adoption Advisor terms

- **Adoption Advisor**: the feature (tool, prompt, resource and guide) that tells a team which Langfuse capabilities to turn on next. Not: a general Langfuse health check (that is `audit-langfuse-health`, which the Advisor absorbs).
- **Profile**: one of `solo`, `team`, `governed`. Chosen by the user, never inferred silently. Decides which checks apply and how strict the bars are.
- **Capability area**: one of the eight sections of the Adoption Guide (tracing, metadata, cost, prompts, scores, datasets, dashboards, access). Not: a Langfuse toolset.
- **Check**: one measurable statement about a project (for example "every score name has a score config") with a pass, warn or fail result and the evidence behind it. Not: a recommendation.
- **Verdict**: the plan status of a capability area for a profile: `now`, `later` or `skip`. Comes from the guide; a check result can move `now` to `done`.
- **Recommendation**: one next action tied to a failed or warned check, with the tool (built-in or this server) or UI step that performs it. Not: a verdict.
- **Adoption report**: the structured output of `audit-langfuse-adoption`: profile, per-area verdicts, checks with evidence, ordered recommendations, data-source errors. Not: a score out of 100 (there is one, but it is a summary, not the report).
- **Evidence**: the counts and sample IDs a check used, so a human can verify it. Not: an opinion.
- **Data source error**: an API read that failed during the audit. Reported, never silently treated as "zero".

Bottom line: `now` / `later` / `skip` are verdicts about areas; `pass` / `warn` / `fail` are results of checks; recommendations are the actions that move checks to `pass`.
