# ---------------------------------------------------------------------------------------------------
# Container image for the backend (Express API + static frontend).
#
# Single stage on purpose. Multi-stage builds exist to leave compilers and build output behind, and
# this project has no build step: the image needs Node, the production dependencies, and the files
# below, nothing else.
# ---------------------------------------------------------------------------------------------------

# Node 22 matches CI and local development. Alpine keeps the image small; nothing here has native
# modules, so musl versus glibc does not matter.
FROM node:22-alpine

# Links the published image to this repository on GitHub. That link is what lets the repository's own
# GitHub Actions runs push new versions of it without a separate access token.
LABEL org.opencontainers.image.source="https://github.com/AndrewPeng138/movie_recommender"

WORKDIR /app

# Dependencies first, application second. Docker caches each instruction as a layer and reuses it
# until its inputs change. package*.json changes rarely and the code changes constantly, so copying
# them separately means an ordinary code edit rebuilds in seconds instead of re-running npm ci.
#
# `npm ci` installs exactly what the lockfile says (the same guarantee CI and Render rely on), and
# --omit=dev leaves out eslint and jsdom, which only tests and lint need.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# An explicit allowlist rather than `COPY . .`, so a new file in the repo (a stray .env, a results
# dump) cannot end up in a public image by accident. .dockerignore is the second layer of defence.
COPY server.js ./
COPY lib/ ./lib/
COPY public/ ./public/

# The two scoring artifacts the server reads at boot. If they are missing, lib/recommend.js falls
# back to the legacy scorer without failing, so a broken image would still look healthy. The boot
# log line "TF-IDF model loaded" is what proves they made it in.
COPY data/idf.json data/quality.json ./data/

# Lets /api/health report which commit is running, so a deploy can prove the new revision is the
# one serving. Left empty for local builds, which the server reports as null.
ARG GIT_SHA=""
ENV GIT_SHA=$GIT_SHA

ENV NODE_ENV=production

# The official image ships a non-root `node` user. The files above stay owned by root, so even a
# compromised process cannot rewrite the code it is running. Nothing needs write access: the
# production cache lives in memory.
USER node

EXPOSE 3001

# Exec form (a JSON array), so node runs as PID 1 and receives the platform's SIGTERM directly. The
# shell form would wrap it in /bin/sh, which does not forward signals.
CMD ["node", "server.js"]
