# syntax=docker/dockerfile:1
# Loge controller + panel. Node runs the server's TypeScript directly (type stripping); the UI is built here with Vite
# and served as static files.
FROM node:24-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@11.24.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml ./

FROM base AS web
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.web.json tsconfig.player.json ./
COPY web ./web
COPY player ./player
COPY src ./src
# the licences of what the two bundles contain (licenses.txt in each)
COPY scripts/licences ./scripts/licences
COPY scripts/release/sources.ts ./scripts/release/sources.ts
# where the source of this build is, for the link in the panel and the player (player/src/lib/source.ts)
ARG LOGE_SOURCE=""
RUN VITE_LOGE_SOURCE="$LOGE_SOURCE" sh -c "pnpm build:web && pnpm build:player"

FROM base AS deps
RUN pnpm install --prod --frozen-lockfile

FROM node:24-bookworm-slim
# ghcr.io links the package ghcr.io/loge-media/loge-server to this repository by this label.
LABEL org.opencontainers.image.source="https://github.com/loge-media/loge" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
# smbclient lists a NAS's SMB shares for the storage dialog (share listing is DCE/RPC over SMB; no small JS library does
# it). NFS exports are asked for in TypeScript, mounts are done by Docker, so nothing else is needed.
RUN apt-get update && apt-get install -y --no-install-recommends smbclient && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production LOGE_DATA=/data
COPY --from=deps /app/node_modules ./node_modules
COPY package.json versions.json LICENSE ./
COPY src ./src
COPY --from=web /app/web/dist ./web/dist
COPY --from=web /app/player/dist ./player/dist
# /app/licenses: every Debian and npm package in here with its licence and source; stops the build when one has none
COPY scripts/licences /build/scripts/licences
COPY scripts/release/sources.ts /build/scripts/release/sources.ts
COPY scripts/desktop/npm-sources.json /build/scripts/desktop/npm-sources.json
RUN node /build/scripts/licences/image.ts write && rm -r /build
VOLUME /data
EXPOSE 8080
# GET /api/health of the panel; passes for the one-shot commands (apply, doctor, export, swap, …), see src/healthcheck.ts
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "--disable-warning=ExperimentalWarning", "/app/src/healthcheck.ts"]
# node:sqlite (panel accounts) still prints an experimental warning on Node 24
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "/app/src/main.ts"]
CMD ["serve"]
