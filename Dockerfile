# syntax=docker/dockerfile:1
# Base images are digest-pinned (node:24-alpine ships OpenSSL 3.5.x).

# ---- build: compile TypeScript (dev dependencies, no lifecycle scripts) ----
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY test ./test
RUN npm run build

# ---- deps: production dependencies only ----
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---- runtime ----
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ARG VERSION=3.0.0
ARG REVISION=unknown
LABEL org.opencontainers.image.title="mcp-server-langfuse" \
      org.opencontainers.image.description="Hardened MCP server for Langfuse prompt management, observability and evaluation" \
      org.opencontainers.image.source="https://github.com/davejroy/mcp-server-langfuse" \
      org.opencontainers.image.url="https://github.com/davejroy/mcp-server-langfuse" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.base.name="docker.io/library/node:24-alpine"

# The runtime never needs a package manager: drop npm/npx/corepack/yarn to
# shrink the attack surface (and their transitive CVEs). /data is the only
# writable path the app uses (optional MCP_AUDIT_LOG_PATH); everything else
# can run on a read-only root filesystem.
# The pinned base still ships busybox 1.38.0-r9 (CVE-2026-124747, wget heap
# overflow; fixed in r12). Drop the upgrade once the base digest includes it.
RUN apk upgrade --no-cache busybox busybox-binsh ssl_client \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && mkdir -p /data && chown node:node /data

WORKDIR /app
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3080 \
    MCP_HTTP_PATH=/mcp \
    # Memory guard: keep the V8 heap below the container limit (compose
    # mem_limit 256m). Override NODE_OPTIONS to tune.
    NODE_OPTIONS="--max-old-space-size=192"

COPY --chown=root:root package.json ./
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=builder --chown=root:root /app/build/src ./build/src

EXPOSE 3080
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3080/health >/dev/null || exit 1
STOPSIGNAL SIGTERM
CMD ["node", "./build/src/index.js"]
