# syntax=docker/dockerfile:1.7
#
# cctv-api production image (multi-stage, non-root, no package manager in the final stage).
#
#   docker build -t cctv-api:<version> .
#   docker run --env-file <prod.env> -p 4000:4000 cctv-api:<version>
#
# Release steps run from the same image, never automatically at container start
# (see deploy/docker-compose.prod.yml → service "migrate" and docs/ops/DEPLOYMENT.md):
#   docker run --rm -e DATABASE_URL=<migrator url> cctv-api:<version> prisma migrate deploy
#   docker run --rm -e DATABASE_URL=<migrator url> cctv-api:<version> \
#     prisma db execute --file deploy/sql/grants.sql --schema prisma/schema.prisma
#   docker run --rm --env-file <prod.env> -e ALLOW_PRODUCTION_SEED=bootstrap \
#     -e BOOTSTRAP_ADMIN_EMAIL=... -e BOOTSTRAP_ADMIN_PASSWORD=... cctv-api:<version> node dist/seed/run.js
#
# The base image is pinned by version AND digest (verified against the registry). Bump both
# together — Dependabot proposes the update — and let CI rebuild and rescan.
ARG NODE_IMAGE=node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0

# ── base: OS packages shared by every stage ──────────────────────────────────
FROM ${NODE_IMAGE} AS base
WORKDIR /app
# `apk upgrade`: security fixes of OS packages published after the base image was built (the
# image scan in CI gates on them). openssl: required by the Prisma engines. tini: PID 1 that
# reaps zombies and forwards SIGTERM/SIGINT to node, which then shuts down gracefully
# (src/server.ts).
RUN apk upgrade --no-cache && apk add --no-cache openssl tini

# ── deps: full dependency tree for compiling ─────────────────────────────────
FROM base AS deps
COPY package.json package-lock.json ./
# The schema must exist before `npm ci`: the postinstall hook runs `prisma generate`.
COPY prisma/schema.prisma ./prisma/schema.prisma
RUN npm ci --no-audit --no-fund

# ── build: TypeScript → dist/ ────────────────────────────────────────────────
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ── prod-deps: runtime dependencies only, with the generated Prisma client ───
FROM base AS prod-deps
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY prisma/schema.prisma ./prisma/schema.prisma
# `prisma` is a runtime dependency on purpose (migrate deploy is a release step of this image);
# postinstall therefore generates the client here for the image's own platform (linux-musl).
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ── runtime ──────────────────────────────────────────────────────────────────
FROM base AS runtime
ENV NODE_ENV=production \
    PORT=4000 \
    # The Prisma CLI must not phone home or try to write an update-check cache: the container
    # runs with a read-only root filesystem.
    CHECKPOINT_DISABLE=1 \
    PRISMA_HIDE_UPDATE_MESSAGE=1 \
    # `prisma …` resolves to the pinned CLI in node_modules (npm/npx are removed below).
    PATH=/app/node_modules/.bin:$PATH

# Nothing at runtime installs packages: drop npm, npx, corepack and yarn from the final image
# (smaller attack surface, and no bundled-npm findings in the image scan).
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

# Application files are owned by root and only readable by the runtime user: a compromised
# process cannot rewrite its own code even without the read-only root filesystem.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Schema + migrations for `prisma migrate deploy`, and the runtime-role grants applied after it.
COPY prisma ./prisma
COPY deploy/sql/grants.sql ./deploy/sql/grants.sql

LABEL org.opencontainers.image.title="cctv-api" \
      org.opencontainers.image.description="CCTV operations + workforce attendance CRM — API" \
      org.opencontainers.image.licenses="UNLICENSED"

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

STOPSIGNAL SIGTERM
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
