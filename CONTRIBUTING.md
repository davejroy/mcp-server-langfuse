# Contributing to `mcp-server-langfuse`

Thanks for contributing! These guidelines keep the repository easy to review, safe to deploy on self-hosted infrastructure, and consistent across MCP clients.

This project is a standalone continuation of the original `langfuse/mcp-server-langfuse`, which Langfuse archived on 2026-11-26. Pull requests go to this repository, not upstream.

## Branching & Commit Conventions

1. **Always branch off `main`** using a descriptive prefix:
   - `feat/<short-description>` for new tools, transports, or automations
   - `fix/<short-description>` for bug fixes
   - `docs/<short-description>` for documentation and client config updates
   - `chore/<short-description>` for dependency or CI maintenance
2. **Use Conventional Commits** for every commit message:
   - `feat(tools): add promote-trace-to-dataset automation`
   - `fix(prompts): bound concurrency and enable SDK prompt caching`
   - `docs(clients): add Codex and ChatGPT Streamable HTTP guides`
3. **Keep pull requests focused and atomic.** One feature or fix per PR makes review and rollback straightforward.

## Local Development Workflow

```bash
git clone https://github.com/<your-username>/mcp-server-langfuse.git
cd mcp-server-langfuse
git remote add upstream https://github.com/davejroy/mcp-server-langfuse.git
npm install
cp .env.example .env
npm run typecheck
npm test
```

The CI gates can be run locally too:

```bash
npm run test:coverage                         # minimum coverage
npm ci --prefix tools/lint && npm run lint    # SonarQube's rules
bash scripts/live-langfuse.sh v4              # every tool on a throwaway Langfuse (Docker); also v3
node scripts/live-check.mjs                   # read tools on your own Langfuse, changes nothing
```

Test interactively with the MCP Inspector before opening a PR:

```bash
npx @modelcontextprotocol/inspector node ./build/src/index.js
```

## Code Quality & Security Checklist

- **Strict TypeScript:** `npm run typecheck` and `npm test` must pass with zero warnings or errors.
- **Clean audit:** `npm audit --omit=dev` must report zero high or critical findings. Pin exact versions for runtime dependencies.
- **No secrets in git:** Never commit `.env`, Langfuse API keys (`pk-lf-`, `sk-lf-`), AI Gateway keys, or `MCP_AUTH_TOKEN` values.
- **Bounded queries:** Every observability read tool must default to a bounded time window (`fromTimestamp`/`toTimestamp`) and reasonable `limit` so self-hosted Langfuse instances are never overloaded.
- **Documentation:** Update `README.md` and `configs/` whenever you add tools, environment variables, or client transport options.
- **JSDoc comments:** Document exported functions, configuration fields, and non-obvious error handling.

## Pull Request Process

1. Rebase onto the latest `main` before opening your PR.
2. Fill out the PR template completely, including verification commands and client compatibility notes (Claude Desktop, Claude Code, Codex, ChatGPT).
3. Link any related issues using `Closes #<issue-number>`.
