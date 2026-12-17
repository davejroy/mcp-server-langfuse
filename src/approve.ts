#!/usr/bin/env node
/**
 * Out-of-band HITL approval token minting (human-only path).
 *
 * The MCP server never exposes a tool that mints approval tokens, so a model
 * cannot approve its own writes. A human with access to MCP_APPROVAL_SECRET
 * (e.g. `docker exec` into the container) mints a single-use token:
 *
 *   node build/src/approve.js --action promote-prompt-label \
 *     --target 'default:my-prompt:v4->production' [--ttl 300]
 *
 * and pastes it into the agent session as the tool's `approvalToken`.
 */

import { HitlApprovalManager } from "./governance.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const secret = (process.env.MCP_APPROVAL_SECRET ?? process.env.MCP_HITL_SECRET)?.trim();
const action = arg("action");
const target = arg("target");
const ttl = Number(arg("ttl") ?? "300");

if (!secret || secret.length < 32) {
  console.error("MCP_APPROVAL_SECRET (>= 32 chars) must be set in the environment.");
  process.exit(2);
}
if (!action || !target || !Number.isFinite(ttl) || ttl <= 0) {
  console.error("usage: approve.js --action <tool-name> --target <target> [--ttl <seconds, max 3600>]");
  process.exit(2);
}

const issued = new HitlApprovalManager(secret).issue(action, target, ttl);
process.stdout.write(`${JSON.stringify({ action, target, ...issued })}\n`);
