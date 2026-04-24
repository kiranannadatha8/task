# syntax=docker/dockerfile:1.7

# --- Stage 1: builder -------------------------------------------------------
# Full toolchain: pnpm + TypeScript + tsup. Discarded in the final image.
FROM node:22-alpine AS builder

RUN corepack enable

WORKDIR /app

# Copy manifests first so the install layer caches when src changes.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

# Copy sources and build. tsup writes dist/server.js.
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN pnpm build

# Prune to prod-only deps so the final image only carries what server.js
# actually requires at runtime (Fastify, OpenAI SDK, Zod, Pino, p-limit).
RUN pnpm prune --prod

# --- Stage 2: runtime -------------------------------------------------------
# Slim final image: Node + pruned node_modules + dist/. No pnpm, no TS, no tests.
FROM node:22-alpine AS runtime

# Unprivileged user — never run Node as root in containers.
# The `node` user already exists in the base image.
WORKDIR /app

# Bring over only the artefacts needed at runtime.
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./

# Create the writable cache directory. Render's free tier is ephemeral —
# persistence across deploys is not guaranteed; within a container's lifetime
# it's fine, which is what we need for the evaluator retry flow.
RUN mkdir -p /app/data/cache && chown -R node:node /app/data

USER node

# Render injects PORT at runtime; this default matches local dev / docs.
ENV PORT=8080 \
    HOST=0.0.0.0 \
    NODE_ENV=production \
    CACHE_PATH=/app/data/cache/predictions.jsonl \
    MODEL=gpt-5.4-nano \
    LOG_MODE=json

EXPOSE 8080

# Healthcheck hits our /healthz endpoint so Render / Docker can observe liveness.
# No curl in the slim image; use Node's built-in http instead.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist/server.js"]
