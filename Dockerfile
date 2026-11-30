# syntax=docker/dockerfile:1.7
#
# cctv-api production image (multi-stage, non-root).
#
#   docker build -t cctv-api:<version> .
#   docker run --env-file <prod.env> -p 4000:4000 cctv-api:<version>
#
# Release steps run from the same image, never automatically at container start:
#   docker run --rm --env-file <prod.env> cctv-api:<version> npx prisma migrate deploy
#   docker run --rm --env-file <prod.env> -e ALLOW_PRODUCTION_SEED=bootstrap \
#     -e BOOTSTRAP_ADMIN_EMAIL=... -e BOOTSTRAP_ADMIN_PASSWORD=... cctv-api:<version> node dist/seed/run.js
#
# The base image is pinned to a Node minor release (never a floating "24" / "lts" tag).
# For fully reproducible builds pin the digest as well: node:24.12-alpine@sha256:<digest>.
ARG NODE_IMAGE=node:24.12-alpine

# ── base: OS packages shared by every stage ──────────────────────────────────
FROM ${NODE_IMAGE} AS base
WORKDIR /app
# openssl: required by the Prisma engines. tini: PID 1 that forwards SIGTERM for graceful shutdown.
RUN apk add --no-cache openssl tini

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
    PORT=4000
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# Schema + migrations for `prisma migrate deploy`.
COPY --chown=node:node prisma ./prisma

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
