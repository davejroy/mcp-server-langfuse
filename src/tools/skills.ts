/**
 * Toolset: skills.
 *
 * Uses Langfuse's native Skills API (`/api/public/skills`). When that answers
 * 404/405/501 (older Langfuse, or a skill stored the old way), falls back to
 * the v2.x convention: prompts tagged `skill` (or a custom `skillTag`).
 */

import { z } from "zod";
import { LangfuseHttpError, promptBodyText } from "../langfuse-client.js";
import { INPUT_LIMITS } from "../schemas.js";
import { errorResult, okResult } from "../utils.js";
import type { ToolContext } from "./context.js";

/** Names the Skills API accepts. It answers 400 to anything else, such as a prompt in a folder. */
const NATIVE_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Runs a native Skills API call; `null` when the server answers "no such thing". */
async function tryNative<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof LangfuseHttpError && [404, 405, 501].includes(error.status)) return null;
    throw error;
  }
}

export function registerSkillsTools(t: ToolContext): void {
  const { registry, config, registerTool } = t;

  registerTool(
    "list-skills",
    "read",
    "List versioned agent skills in Langfuse. Uses the native Skills API; on Langfuse versions without it, lists prompts tagged 'skill' (or skillTag).",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      search: z.string().max(INPUT_LIMITS.name).optional().describe("Free-text search over names and descriptions (native API)."),
      tag: z.string().max(INPUT_LIMITS.name).optional().describe("Filter by tag (native API)."),
      label: z.string().max(INPUT_LIMITS.label).optional().describe("Prompt label for the tagged-prompt fallback."),
      skillTag: z
        .string()
        .max(INPUT_LIMITS.name)
        .default("skill")
        .describe("Tag that marks skills in the tagged-prompt fallback (default 'skill')."),
      page: z.coerce.number().int().min(1).default(1).describe("Page number, starting at 1."),
      limit: z.coerce.number().int().min(1).max(100).default(50).describe("Maximum number of results to return."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const native = await tryNative(() =>
          ctx.breaker.execute(() =>
            ctx.api.skillsList({ search: args.search, tag: args.tag, page: args.page, limit: args.limit })
          )
        );
        if (native) {
          return okResult({
            project: ctx.name,
            source: "skills-api",
            skills: native.data.map((s) => ({
              name: s.name,
              description: s.description,
              tags: s.tags,
              latestVersion: s.latestVersion,
              productionVersion: s.productionVersion,
              updatedAt: s.latestVersionLastUpdatedAt,
            })),
            meta: native.meta,
          });
        }

        const res = await ctx.breaker.execute(() =>
          ctx.api.promptsList({
            limit: args.limit,
            page: args.page,
            label: args.label ?? config.defaultPromptLabel,
            tag: args.skillTag,
          })
        );
        return okResult({
          project: ctx.name,
          source: "tagged-prompts",
          skillTag: args.skillTag,
          skills: res.data.map((s) => ({
            name: s.name,
            versions: s.versions,
            labels: s.labels,
            tags: s.tags,
            lastUpdatedAt: s.lastUpdatedAt,
          })),
          meta: res.meta,
        });
      } catch (error) {
        return errorResult("Failed to list skills", error);
      }
    }
  );

  registerTool(
    "get-skill",
    "read",
    "Load one versioned agent skill (SKILL.md and its files) from Langfuse. Uses the native Skills API; falls back to a tagged prompt.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      name: z.string().min(1).max(INPUT_LIMITS.name).describe("Skill name in Langfuse."),
      label: z.string().max(INPUT_LIMITS.label).optional().describe("Skill label (defaults to the configured default label)."),
      version: z.coerce.number().int().positive().optional().describe("Specific numeric skill version."),
      includeContent: z
        .boolean()
        .default(true)
        .describe("Include file contents (native API). Set false for the file list only."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const label = args.version !== undefined ? undefined : args.label ?? config.defaultPromptLabel;
        const native = NATIVE_SKILL_NAME.test(args.name)
          ? await tryNative(() =>
              ctx.breaker.execute(() =>
                ctx.api.skillsGet(args.name, {
                  version: args.version,
                  label,
                  includeContent: args.includeContent,
                })
              )
            )
          : null;
        if (native) {
          return okResult({
            project: ctx.name,
            source: "skills-api",
            name: native.name,
            description: native.description,
            version: native.version,
            labels: native.labels,
            tags: native.tags,
            frontmatter: native.frontmatter ?? null,
            files: native.files.map((f) => ({
              path: f.path,
              contentType: f.contentType,
              contentLength: f.contentLength,
              sha256: f.sha256Hash,
              ...(f.content !== undefined ? { content: f.content } : {}),
            })),
          });
        }

        const skill = await ctx.breaker.execute(() =>
          ctx.prompts.get(args.name, {
            version: args.version,
            label,
            cacheTtlSeconds: config.promptCacheTtlSeconds,
          })
        );
        return okResult({
          project: ctx.name,
          source: "tagged-prompts",
          name: skill.name,
          version: skill.version,
          labels: skill.labels,
          tags: skill.tags,
          config: skill.config,
          instructions: skill.type === "text" ? skill.prompt : promptBodyText(skill),
        });
      } catch (error) {
        return errorResult(`Failed to load skill '${args.name}'`, error);
      }
    }
  );
}
