# syntax=docker/dockerfile:1

# ---- build ------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app

ENV PNPM_HOME=/pnpm \
    PATH="/pnpm:$PATH"
RUN corepack enable

# Install with lockfile, then compile TypeScript.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build \
 && pnpm prune --prod

# ---- runtime ----------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

# Migrations are read at boot (under a pg_advisory_lock), so they ship alongside
# the compiled app. ca-certificates covers Postgres verify-full + R2 TLS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin see \
 && mkdir -p /data/media /app \
 && chown -R 10001:10001 /data /app

ENV NODE_ENV=production \
    BIND=0.0.0.0:8080 \
    MEDIA_ROOT=/data/media

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
COPY migrations ./migrations

USER 10001:10001
EXPOSE 8080

ENTRYPOINT ["node", "/app/dist/src/bin/see.js"]
CMD ["api"]
