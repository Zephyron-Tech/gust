# One image for all of Gust: the web UI, the engine, the worker, migrations
# and the `gust` admin commands. The first argument picks the role, see
# infra/prod/entrypoint.sh. CI publishes it to ghcr.io/zephyron-tech/gust.
FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /gust
COPY . .
RUN pnpm install --frozen-lockfile
ENV NEXT_TELEMETRY_DISABLED=1
# A throwaway secret for the build only (Better Auth reads it at import); not kept in the image.
RUN BETTER_AUTH_SECRET=build-only-not-a-secret pnpm --filter @gust/web build

FROM node:24-alpine
# postgresql17-client: pg_dump and pg_restore for the worker's per-database backups; must match postgres:17 (v3.22 and v3.23 ship it).
RUN apk add --no-cache tini postgresql17-client && corepack enable
WORKDIR /gust
COPY --from=build /gust /gust
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
ARG GUST_VERSION=dev
ENV GUST_VERSION=$GUST_VERSION
# Every role runs as the unprivileged `node` user (uid 1000). The code stays
# owned by root, so a compromised process cannot rewrite it. Writable: Next's
# runtime cache, and the folders compose mounts (backups, update requests,
# registry accounts). A named volume mounted on an empty folder takes the
# folder's owner, so these start out owned by node; bind mounts from the host
# must be chowned to 1000:1000 by install.sh.
RUN chmod +x infra/prod/entrypoint.sh \
  && mkdir -p apps/web/.next/cache /backups /gust-requests /registry-auth \
  && chown -R node:node apps/web/.next/cache /backups /gust-requests /registry-auth
USER node
ENTRYPOINT ["/sbin/tini", "--", "/gust/infra/prod/entrypoint.sh"]
CMD ["web"]
