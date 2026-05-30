# ── Build stage ───────────────────────────────────────────────────────────────
FROM node:20-slim AS deps
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM node:20-alpine
WORKDIR /app

# su-exec is Alpine's lightweight setuid helper; the entrypoint uses it to
# drop from root → node after fixing the bind-mount ownership at startup.
RUN apk add --no-cache su-exec

# Copy deps and source
COPY --from=deps /app/node_modules ./node_modules
COPY package.json    ./
COPY server.js       ./
COPY index.html      ./
COPY mail.html       ./
COPY entrypoint.sh   /entrypoint.sh

# Pre-create data dirs so the entrypoint only needs to chown, not mkdir.
# Also make sure the entrypoint is executable.
RUN mkdir -p /app/uploads /app/mail-data \
    && chown -R node:node /app \
    && chmod +x /entrypoint.sh

# NOTE: No 'USER node' here — the entrypoint runs as root so it can chown
# the bind-mounted volume, then immediately drops to the node user via su-exec.

EXPOSE 8080

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "server.js"]
