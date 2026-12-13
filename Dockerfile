# ---- build ----
FROM node:22-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime ----
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends dumb-init && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 1001 --create-home clawd
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
COPY skills ./skills
RUN mkdir -p /app/data /app/logs && chown -R clawd /app
USER clawd
ENV NODE_ENV=production \
    DATABASE_PATH=/app/data/clawd.db \
    SKILLS_DIR=/app/skills
VOLUME ["/app/data", "/app/skills/learned"]
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/index.js"]
