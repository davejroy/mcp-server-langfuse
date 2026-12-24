/**
 * Server identity. The version comes from package.json so there is one
 * source of truth (build/src/version.js -> ../../package.json).
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkg = require("../../package.json") as { version: string };

export const SERVER_NAME = "mcp-server-langfuse";
export const SERVER_VERSION: string = pkg.version;
