# syntax=docker/dockerfile:1.6

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000

# App code
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json server.js mcp-game.js ./
COPY public ./public
COPY sounds ./sounds

# Seed puzzle file. At runtime the /app/data directory is mounted as a
# volume; the entrypoint seeds it on first boot if it's empty.
COPY puzzles.json /app/puzzles.seed.json

# Simple entrypoint: if the mounted puzzles file is missing, seed it.
RUN printf '#!/bin/sh\nset -e\nmkdir -p /app/data\nif [ ! -f /app/data/puzzles.json ]; then\n  cp /app/puzzles.seed.json /app/data/puzzles.json\nfi\nln -sfn /app/data/puzzles.json /app/puzzles.json\nexec node server.js\n' > /entrypoint.sh \
    && chmod +x /entrypoint.sh \
    && chown -R node:node /app

USER node
EXPOSE 3000
ENTRYPOINT ["/entrypoint.sh"]
