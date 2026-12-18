/**
 * Toolset: skills.
 *
 * Uses Langfuse's native Skills API (`/api/public/skills`). On Langfuse
 * versions without it (404/405/501), falls back to the v2.x convention:
 * prompts tagged `skill` (or a custom `skillTag`).
 */

import { z } from "zod";
import {
  getPromptClient,
  promptBodyText,
  sdkErrorStatus,
  type ProjectContext,
} from "../langfuse-client.js";
import { errorResult, okResult } from "../utils.js";
import type { ToolContext } from "./context.js";

/** True when an SDK error means "this endpoint does not exist here". */
function isMissingEndpoint(error: unknown): boolean {
  const status = (error as { statusCode?: unknown })?.statusCode;
  return status === 404 || status === 405 || status === 501;
}

/** Native Skills API, or `null` when the server does not have it. */
async function tryNative<T>(ctx: ProjectContext, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    if (isMissingEndpoint(error)) return null;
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
      project: z.string().optional().describe("Optional Langfuse project profile name."),
      search: z.string().optional().describe("Free-text search over skill names and descriptions (native API)."),
      tag: z.string().optional().describe("Filter by tag."),
      label: z.string().optional().describe("Prompt label for the tagged-prompt fallback."),
      skillTag: z
        .string()
        .default("skill")
        .describe("Tag that marks skills in the tagged-prompt fallback (default 'skill')."),
      page: z.coerce.number().int().min(1).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const native = await tryNative(ctx, () =>
          ctx.call((o) =>
            ctx.client.api.skills.list(
              { search: args.search, tag: args.tag, page: args.page, limit: args.limit },
              o
            )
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

        const res = await ctx.call((o) =>
          ctx.client.api.prompts.list(
            {
              limit: args.limit,
              page: args.page,
              label: args.label ?? config.defaultPromptLabel,
              tag: args.tag ?? args.skillTag,
            },
            o
          )
        );
        return okResult({
          project: ctx.name,
          source: "tagged-prompts",
          skillTag: args.tag ?? args.skillTag,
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
      project: z.string().optional().describe("Optional Langfuse project profile name."),
      name: z.string().min(1).describe("Skill name in Langfuse."),
      label: z.string().optional().describe("Skill label (defaults to the configured default label)."),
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
        const native = await tryNative(ctx, () =>
          ctx.call((o) =>
            ctx.client.api.skills.get(
              args.name,
              { version: args.version, label, includeContent: args.includeContent },
              o
            )
          )
        );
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

        const skill = await getPromptClient(ctx, args.name, {
          version: args.version,
          label,
          cacheTtlSeconds: config.promptCacheTtlSeconds,
        });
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
        const status = sdkErrorStatus(error);
        return errorResult(`Failed to load skill '${args.name}'`, status ?? error);
      }
    }
  );
}
