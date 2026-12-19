# Multi-stage Dockerfile for Athena Scraper
# Matches locked playwright@1.66.1 with Ubuntu 24.04 (Noble) & preinstalled Chromium deps.

FROM mcr.microsoft.com/playwright:v1.66.1-noble AS builder

WORKDIR /app

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# Native toolchain for better-sqlite3 fallback compilation (amd64 & arm64)
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# Install dependencies with workspace lockfile caching
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN npm ci

# Copy application source and build server + web
COPY apps ./apps
RUN npm run build \
  && npm prune --omit=dev \
  && rm -rf apps/server/src apps/web/src apps/web/node_modules


FROM mcr.microsoft.com/playwright:v1.66.1-noble AS runner

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DATA_DIR=/app/data \
    PLAYWRIGHT_HEADLESS=true \
    PLAYWRIGHT_NO_SANDBOX=true \
    TZ=Asia/Jakarta

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps ./apps

RUN mkdir -p /app/data/browser-profile

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/server/dist/index.js"]
