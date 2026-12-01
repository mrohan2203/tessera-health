# Tessera API container (Phase 5b). Small, non-root, read-only friendly. Build from backend/:
#   docker build -t tessera-api .
# Pinned base image; Node runs the TypeScript sources directly (type stripping), so there is no build step.
FROM node:22.14-alpine3.21 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22.14-alpine3.21
# tini reaps processes and forwards signals; the Postgres client is for backups and the restore drill
RUN apk add --no-cache tini postgresql15-client \
 && addgroup -S tessera && adduser -S -G tessera -H -s /sbin/nologin tessera \
 && mkdir -p /etc/ssl/rds
# Amazon RDS certificate bundle, so TLS to the database is verified (PGSSL_CA below)
ADD --chmod=0444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY seed/initial-state.json seed/synthetic.json ./seed/
ENV NODE_ENV=production LISTEN_HOST=0.0.0.0 API_PORT=8787 PGSSL=1 PGSSL_CA=/etc/ssl/rds/global-bundle.pem \
    NODE_OPTIONS="--experimental-strip-types --no-warnings" TZ=UTC
USER tessera
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:8787/api/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/server.ts"]
