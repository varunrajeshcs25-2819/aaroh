# =============================================================================
# Stage 1: Builder — Compile React 19 + Vite 8 static assets
# (Vite 8 requires Node.js >= 20.19 / 22.12+)
# =============================================================================
FROM node:22-alpine AS builder

WORKDIR /app

# Cache npm dependencies in a separate layer
COPY package*.json ./
RUN npm ci

# Copy frontend source and build production bundle into /app/dist
COPY . .
RUN npm run build

# =============================================================================
# Stage 2: Runtime — Serve compiled static files + reverse proxy via Nginx
# Discards Node.js & node_modules (~500 MB -> ~45 MB final image)
# =============================================================================
FROM nginx:1.27-alpine

# Replace default Nginx site config with our SPA + /api reverse-proxy config
COPY nginx.conf /etc/nginx/conf.d/default.conf

# Copy only the compiled static assets from Stage 1
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ > /dev/null || exit 1

CMD ["nginx", "-g", "daemon off;"]
