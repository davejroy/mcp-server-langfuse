/**
 * Toolset: prompts.
 */

import { getPromptClient, promptBodyText } from "../langfuse-client.js";
import { touchesProductionLabel } from "../hitl.js";
import type { ToolContext } from "./context.js";
import { diffPromptVersions } from "../governance.js";
import { errorResult, lintPromptTemplate, okResult } from "../utils.js";
import { z } from "zod";

export function registerPromptsTools(t: ToolContext): void {
  const { registry, config, listPromptsHandler, getPromptHandler, approve, registerTool } = t;

  registerTool(
    "get-prompts",
    "read",
    "List prompts stored in Langfuse with optional label, tag, name, project, and pagination filters.",
    {
      project: z.string().optional().describe("Optional Langfuse project profile name."),
      cursor: z.string().optional().describe("Pagination cursor (page number string)."),
      label: z
        .string()
        .optional()
        .describe(
          `Filter by prompt label (defaults to '${config.defaultPromptLabel}'; pass empty string for all).`
        ),
      tag: z.string().optional().describe("Filter prompts by tag."),
      name: z.string().optional().describe("Filter prompts by exact name."),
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
      project: z.string().optional().describe("Optional Langfuse project profile name."),
      name: z.string().describe("Exact name of the prompt in Langfuse."),
      label: z.string().optional().describe("Prompt label (e.g. 'production', 'staging', 'latest')."),
      version: z.coerce.number().int().positive().optional().describe("Specific numeric prompt version."),
      arguments: z.record(z.string(), z.string()).optional().describe("Template variables as key-value pairs."),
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
    "Create a new versioned text or chat prompt in Langfuse with optional labels, tags, model config, and commit message. Labelling it 'production' asks the human to approve first.",
    {
      project: z.string().optional().describe("Optional Langfuse project profile name."),
      name: z.string().min(1).describe("Prompt name."),
      type: z.enum(["text", "chat"]).describe("Prompt format: 'text' or 'chat'."),
      textPrompt: z.string().optional().describe("Prompt body when type is 'text'."),
      chatPrompt: z
        .array(
          z.object({
            role: z.string(),
            content: z.string(),
          })
        )
        .optional()
        .describe("Ordered message array when type is 'chat'."),
      labels: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      commitMessage: z.string().optional(),
    },
    async (args) => {
      try {
        if (touchesProductionLabel(args.labels)) {
          const approval = await approve({
            action: "create-prompt",
            confirmName: args.name,
            summary: `Create a new version of prompt '${args.name}' and label it 'production' (it becomes the live version).`,
            project: registry.get(args.project).name,
          });
          if (!approval.approved) {
            return errorResult("Production prompt write not approved", approval.reason);
          }
        }
        const ctx = registry.get(args.project);
        if (args.type === "text") {
          if (!args.textPrompt) {
            return errorResult(
              "Invalid create-prompt payload",
              "textPrompt is required when type is 'text'."
            );
          }
          const lint = lintPromptTemplate(args.textPrompt);
          const created = await ctx.call((o) => ctx.client.api.prompts.create({
              type: "text",
              name: args.name,
              prompt: args.textPrompt!,
              labels: args.labels,
              tags: args.tags,
              config: args.config,
              commitMessage: args.commitMessage,
            }, o));
          return okResult({ prompt: created, lint });
        }

        if (!args.chatPrompt || args.chatPrompt.length === 0) {
          return errorResult(
            "Invalid create-prompt payload",
            "chatPrompt with at least one message is required when type is 'chat'."
          );
        }
        const lint = lintPromptTemplate(JSON.stringify(args.chatPrompt));
        const created = await ctx.call((o) => ctx.client.api.prompts.create({
            type: "chat",
            name: args.name,
            prompt: args.chatPrompt!,
            labels: args.labels,
            tags: args.tags,
            config: args.config,
            commitMessage: args.commitMessage,
          }, o));
        return okResult({ prompt: created, lint });
      } catch (error) {
        return errorResult(`Failed to create prompt '${args.name}'`, error);
      }
    }
  );

  registerTool(
    "promote-prompt-label",
    "write",
    "Promote or roll back a Langfuse prompt version by assigning labels (e.g. 'production', 'staging') without a code deploy. Assigning 'production' asks the human to approve first.",
    {
      project: z.string().optional().describe("Optional Langfuse project profile name."),
      name: z.string().min(1).describe("Prompt name."),
      version: z.coerce.number().int().positive().describe("Target version number."),
      newLabels: z.array(z.string().min(1)).min(1).describe("Labels to assign."),
    },
    async (args) => {
      try {
        if (touchesProductionLabel(args.newLabels)) {
          const approval = await approve({
            action: "promote-prompt-label",
            confirmName: args.name,
            summary: `Move the 'production' label of prompt '${args.name}' to version ${args.version} (labels: ${args.newLabels.join(", ")}).`,
            project: registry.get(args.project).name,
          });
          if (!approval.approved) {
            return errorResult("Production promotion not approved", approval.reason);
          }
        }
        const ctx = registry.get(args.project);
        const updated = await ctx.call((o) => ctx.client.api.promptVersion.update(args.name, args.version, {
            newLabels: args.newLabels,
          }, o));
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
    }
  );

  registerTool(
    "diff-prompt-versions",
    "read",
    "Compare two numeric versions of a Langfuse prompt or skill side-by-side (added/removed lines and model config delta).",
    {
      project: z.string().optional(),
      name: z.string().min(1),
      fromVersion: z.coerce.number().int().positive(),
      toVersion: z.coerce.number().int().positive(),
    },
    async (args) => {
      try {
        const ctx = registry.get(args.project);
        const [fromPrompt, toPrompt] = await Promise.all([
          getPromptClient(ctx, args.name, { version: args.fromVersion }),
          getPromptClient(ctx, args.name, { version: args.toVersion }),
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
