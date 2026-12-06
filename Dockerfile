# syntax=docker/dockerfile:1.6

FROM node:22-alpine
WORKDIR /app

# Sibling package. The ../room-client-node repo is brought in as a named
# build context (see docker-compose.yml → build.additional_contexts) so
# the file:../room-client-node dep in package.json resolves. The sibling
# stays in the final image because node_modules/room-client-node is a
# symlink pointing at it.
COPY --from=room-client-node / /app/room-client-node/

WORKDIR /app/wheeloffortune
ENV NODE_ENV=production \
    PORT=3000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js mcp-game.js ./
COPY public ./public
COPY sounds ./sounds

# Seed puzzle file. At runtime /app/wheeloffortune/data is mounted as a
# volume; the entrypoint seeds it on first boot if it's empty.
COPY puzzles.json /app/wheeloffortune/puzzles.seed.json

# Simple entrypoint: if the mounted puzzles file is missing, seed it.
RUN printf '#!/bin/sh\nset -e\ncd /app/wheeloffortune\nmkdir -p data\nif [ ! -f data/puzzles.json ]; then\n  cp puzzles.seed.json data/puzzles.json\nfi\nln -sfn data/puzzles.json puzzles.json\nexec node server.js\n' > /entrypoint.sh \
    && chmod +x /entrypoint.sh \
    && chown -R node:node /app

USER node
EXPOSE 3000
ENTRYPOINT ["/entrypoint.sh"]
