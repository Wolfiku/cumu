# ── Stage 1: build dependencies & app ──────────────────────────────────────────
FROM node:20-alpine AS deps
WORKDIR /app

# Install build tools required for native modules like better-sqlite3
# py3-setuptools is required for distutils support in Python 3.12+ (used by node-gyp)
RUN apk add --no-cache python3 make g++ py3-setuptools

ENV PYTHON=/usr/bin/python3

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

# ── Stage 2: production runtime image ─────────────────────────────────────────
FROM node:20-alpine AS runner
WORKDIR /app

# Install runtime tools: ffmpeg (audio processing), chromaprint (fpcalc:
# recognizes songs by their sound)
RUN apk add --no-cache ffmpeg chromaprint tini wget

ENV NODE_ENV=production
ENV PORT=3000
# Always listen on all interfaces inside the container (Docker maps the port)
ENV HOST=0.0.0.0

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Ensure data directory exists
RUN mkdir -p /app/data /music

EXPOSE 3000

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/server.js"]
