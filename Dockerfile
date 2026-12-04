FROM node:20-bookworm-slim

# Toolchain only used if better-sqlite3 has no prebuilt binary for this platform.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

ENV PORT=3000 \
    DB_PATH=/data/orchestrator.db
EXPOSE 3000
VOLUME ["/data"]
CMD ["node_modules/.bin/tsx", "server/src/index.ts"]
