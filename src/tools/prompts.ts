/** Toolset: prompts. */

import { z } from "zod";
import { diffPromptVersions } from "../governance.js";
import { promptBodyText } from "../langfuse-client.js";
import { protectedLabelsIn, show } from "../hitl.js";
import { INPUT_LIMITS, safeRecord, stringList } from "../schemas.js";
import { errorResult, lintPromptTemplate, okResult } from "../utils.js";
import { type ToolContext } from "./context.js";

export function registerPromptsTools(t: ToolContext): void {
  const { registry, config, listPromptsHandler, getPromptHandler, registerTool } = t;

  registerTool(
    "get-prompts",
    "read",
    "List prompts stored in Langfuse with optional label, tag, name, project, and pagination filters.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      cursor: z.string().max(INPUT_LIMITS.cursor).optional().describe("Pagination cursor (page number string)."),
      label: z
        .string().max(INPUT_LIMITS.label)
        .optional()
        .describe(
          `Filter by prompt label (defaults to '${config.defaultPromptLabel}'; pass empty string for all).`
        ),
      tag: z.string().max(INPUT_LIMITS.name).optional().describe("Filter prompts by tag."),
      name: z.string().max(INPUT_LIMITS.name).optional().describe("Filter prompts by exact name."),
    },
    async (args) => {
      try {
        const res = await listPromptsHandler(
          { method: "prompts/list", params: { cursor: args.cursor } },
          {
            label: args.label,
            tag: args.tag,
            name: args.name,
            project: args.project,
          }
        );
        return okResult(res);
      } catch (error) {
        return errorResult("Failed to list prompts", error);
      }
    }
  );

  registerTool(
    "get-prompt",
    "read",
    "Fetch and compile a Langfuse prompt by name, optionally specifying label, version, project, and template variables.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      name: z.string().max(INPUT_LIMITS.name).describe("Exact name of the prompt in Langfuse."),
      label: z.string().max(INPUT_LIMITS.label).optional().describe("Prompt label (e.g. 'production', 'staging', 'latest')."),
      version: z.coerce.number().int().positive().optional().describe("Specific numeric prompt version."),
      arguments: z.record(z.string().max(256), z.string().max(INPUT_LIMITS.text)).optional().describe("Template variables as key-value pairs."),
    },
    async (args) => {
      try {
        const { mcpResult, metadata } = await getPromptHandler(
          {
            method: "prompts/get",
            params: { name: args.name, arguments: args.arguments },
          },
          { label: args.label, version: args.version, project: args.project }
        );
        return okResult({ ...mcpResult, metadata });
      } catch (error) {
        return errorResult(`Failed to fetch prompt '${args.name}'`, error);
      }
    }
  );

  registerTool(
    "create-prompt",
    "write",
    "Create a new versioned text or chat prompt in Langfuse with optional labels, tags, model config, and commit message. Assigning a protected label such as 'production' needs a person's approval.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      name: z.string().max(INPUT_LIMITS.name).min(1).describe("Prompt name."),
      type: z.enum(["text", "chat"]).describe("Prompt format: 'text' or 'chat'."),
      textPrompt: z.string().max(INPUT_LIMITS.text).optional().describe("Prompt body when type is 'text'."),
      chatPrompt: z
        .array(
          z.object({
            role: z.string().min(1).max(64),
            content: z.string().max(INPUT_LIMITS.text),
          })
        )
        .max(INPUT_LIMITS.chatMessages)
        .optional()
        .describe("Ordered message array when type is 'chat'."),
      labels: stringList(INPUT_LIMITS.label).optional().describe("Labels for the new version, e.g. 'staging'. Protected labels such as 'production' need a person's approval."),
      tags: stringList().optional().describe("Tags for the prompt."),
      config: safeRecord().optional().describe("Model settings stored with the prompt, e.g. model and temperature."),
      commitMessage: z.string().max(INPUT_LIMITS.comment).optional().describe("What changed in this version."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        if (args.type === "text") {
          if (!args.textPrompt) {
            return errorResult(
              "Invalid create-prompt payload",
              "textPrompt is required when type is 'text'."
            );
          }
          const lint = lintPromptTemplate(args.textPrompt);
          const created = await ctx.breaker.execute(() =>
            ctx.api.promptsCreate({
              type: "text",
              name: args.name,
              prompt: args.textPrompt!,
              labels: args.labels,
              tags: args.tags,
              config: args.config,
              commitMessage: args.commitMessage,
            })
          );
          ctx.prompts.invalidate(args.name);
          return okResult({ prompt: created, lint });
        }

        if (!args.chatPrompt || args.chatPrompt.length === 0) {
          return errorResult(
            "Invalid create-prompt payload",
            "chatPrompt with at least one message is required when type is 'chat'."
          );
        }
        const lint = lintPromptTemplate(JSON.stringify(args.chatPrompt));
        const created = await ctx.breaker.execute(() =>
          ctx.api.promptsCreate({
            type: "chat",
            name: args.name,
            prompt: args.chatPrompt!.map((m) => ({
              type: "chatmessage" as const,
              role: m.role,
              content: m.content,
            })),
            labels: args.labels,
            tags: args.tags,
            config: args.config,
            commitMessage: args.commitMessage,
          })
        );
        ctx.prompts.invalidate(args.name);
        return okResult({ prompt: created, lint });
      } catch (error) {
        return errorResult(`Failed to create prompt '${args.name}'`, error);
      }
    },
    {
      approval: {
        // A token for a new version is not a token to make it live, so a
        // protected label is part of the target.
        target: (a) => {
          const live = protectedLabelsIn(a.labels, config);
          return `${a.project ?? registry.defaultProjectName}:${a.name}${live.length > 0 ? `->${live.toSorted().join(",")}` : ""}`;
        },
        targetDoc: "'<project>:<promptName>', plus '-><sorted,protected,labels>' when assigning any",
        confirm: (a) => a.name,
        summary: (a) =>
          `Create a new version of prompt ${show(a.name)} with labels ${show(a.labels?.join(", ") || "none")}.\n` +
          `Text: ${show(a.type === "text" ? a.textPrompt : JSON.stringify(a.chatPrompt), 500)}`,
        labels: (a) => a.labels,
      },
    }
  );

  registerTool(
    "promote-prompt-label",
    "write",
    "Promote or rollback a specific Langfuse prompt version by assigning labels (e.g. 'production', 'staging') without a code deploy. Protected labels such as 'production' need a person's approval.",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      name: z.string().max(INPUT_LIMITS.name).min(1).describe("Prompt name."),
      version: z.coerce.number().int().positive().describe("Target version number."),
      newLabels: stringList(INPUT_LIMITS.label).min(1).describe("Labels to assign."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const updated = await ctx.breaker.execute(() =>
          ctx.api.promptVersionUpdate(args.name, args.version, {
            newLabels: args.newLabels,
          })
        );
        ctx.prompts.invalidate(args.name);
        return okResult({
          message: `Updated labels on '${args.name}' v${args.version}.`,
          prompt: updated,
        });
      } catch (error) {
        return errorResult(
          `Failed to update labels for '${args.name}' v${args.version}`,
          error
        );
      }
    },
    {
      approval: {
        target: (a) =>
          `${a.project ?? registry.defaultProjectName}:${a.name}:v${a.version}->${a.newLabels.toSorted().join(",")}`,
        targetDoc: "'<project>:<promptName>:v<version>-><sorted,labels>'",
        confirm: (a) => a.name,
        summary: (a) =>
          `Move labels ${show(a.newLabels.join(", "))} of prompt ${show(a.name)} to version ${a.version}.`,
        labels: (a) => a.newLabels,
      },
    }
  );

  registerTool(
    "diff-prompt-versions",
    "read",
    "Compare two numeric versions of a Langfuse prompt or skill side-by-side (added/removed lines and model config delta).",
    {
      project: z.string().max(INPUT_LIMITS.project).optional().describe("Langfuse project profile name (see list-projects). Omit for the default project."),
      name: z.string().max(INPUT_LIMITS.name).min(1).describe("Exact name of the prompt or skill."),
      fromVersion: z.coerce.number().int().positive().describe("Older version number to compare from."),
      toVersion: z.coerce.number().int().positive().describe("Newer version number to compare to."),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const [fromPrompt, toPrompt] = await Promise.all([
          ctx.breaker.execute(() => ctx.prompts.get(args.name, { version: args.fromVersion })),
          ctx.breaker.execute(() => ctx.prompts.get(args.name, { version: args.toVersion })),
        ]);
        const fromStr = promptBodyText(fromPrompt, true);
        const toStr = promptBodyText(toPrompt, true);
        return okResult({
          project: ctx.name,
          name: args.name,
          fromVersion: args.fromVersion,
          toVersion: args.toVersion,
          diff: diffPromptVersions(fromStr, toStr, fromPrompt.config, toPrompt.config),
        });
      } catch (error) {
        return errorResult(`Failed to diff prompt '${args.name}'`, error);
      }
    }
  );
}
