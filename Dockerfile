FROM node:20-alpine AS builder

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm ci

COPY tsconfig*.json ./
COPY src/ ./src/

RUN npm run build

# ---

FROM node:20-alpine AS runner

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /usr/src/app/dist ./dist

# Default env var paths (overridden by docker-compose environment section)
ENV GOOGLE_CREDENTIALS_PATH=/data/google-sa.json

# cron jobs met de hand starten: docker exec <container> cron list (src/cron/cron.cli.ts)
RUN printf '#!/bin/sh\nexec node /usr/src/app/dist/cron/cron.cli.js "$@"\n' > /usr/local/bin/cron && chmod +x /usr/local/bin/cron

# Productie: alleen dan wordt er e-mail verstuurd (src/common/omgeving.ts). Pas na de build, anders slaat npm ci de
# devDependencies over
ENV NODE_ENV=production

# Docker healthcheck op GET /Health: gezond zolang de heartbeat STATUS_GOED is (src/mqtt/health.server.ts, PORT)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://localhost:'+(process.env.PORT||3000)+'/Health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "dist/main.js"]
