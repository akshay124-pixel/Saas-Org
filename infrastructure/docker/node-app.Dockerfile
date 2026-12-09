# Backend apps (api | worker | scheduler). Workspace packages ship as TypeScript source and run via tsx.
FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN npm i -g pnpm@12.23.0 && apt-get update && apt-get install -y --no-install-recommends ca-certificates git tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/scheduler/package.json apps/scheduler/
COPY apps/web/package.json apps/web/
COPY packages ./packages-manifests
RUN find packages-manifests -mindepth 2 -maxdepth 2 ! -name package.json -exec rm -rf {} + && mv packages-manifests packages \
 && pnpm install --frozen-lockfile --filter "start-now-hq" --filter "./apps/api" --filter "./apps/worker" --filter "./apps/scheduler" --filter "./packages/*"

FROM base AS runtime
ARG APP
ENV NODE_ENV=production APP=${APP}
# The worker drives the official subscription CLIs headlessly. Log in once inside the container:
#   docker compose exec -it worker claude      (then /login)   and   docker compose exec -it worker codex login
# Credentials persist in the cli-home volume. HQ never handles these credentials.
RUN if [ "$APP" = "worker" ]; then apt-get update && apt-get install -y --no-install-recommends bubblewrap \
 && rm -rf /var/lib/apt/lists/* && npm i -g @anthropic-ai/claude-code @openai/codex; fi
COPY --chown=node:node --from=deps /app ./
COPY --chown=node:node tsconfig.base.json ./
COPY --chown=node:node packages ./packages
COPY --chown=node:node apps/${APP} ./apps/${APP}
RUN mkdir -p /var/hq/workspaces && chown node:node /app /var/hq /var/hq/workspaces
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "exec node --import tsx apps/${APP}/src/main.ts"]
