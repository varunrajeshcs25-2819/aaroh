# Official lightweight Node.js 22 LTS image on Alpine Linux
FROM node:22-alpine

# Set working directory inside the container
WORKDIR /app

# 1. Copy dependency manifests first so Docker caches `npm ci` when only server.js changes
COPY package*.json ./
RUN npm ci --omit=dev

# 2. Copy backend application code
COPY server.js ./

# 3. Create Multer temporary upload directory and assign ownership to non-root `node` user
RUN mkdir -p /app/uploads && chown -R node:node /app

# Run as unprivileged user instead of root (container security best practice)
USER node

EXPOSE 3000

# Container healthcheck verifying Express + PostgreSQL connectivity
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
