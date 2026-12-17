# syntax=docker/dockerfile:1
#
# RustDesk Web Controller
# Builds the TypeScript session core and serves the browser controller with nginx.
#
# The Flutter Web UI bundle (main.dart.js, assets/, canvaskit/) is committed, so a
# plain `docker build` produces a self-contained, runnable image.
#
# Deployment defaults (rendezvous server, relay, public key) are written at
# container start from RUSTDESK_SERVER / RUSTDESK_RELAY / RUSTDESK_KEY.

# ---- Stage 1: build the TypeScript session core ----
FROM node:20-bookworm-slim AS builder
WORKDIR /app/web/js
COPY web/js/package.json web/js/package-lock.json ./
RUN npm ci
COPY web/js/ ./
RUN npm run build

# ---- Stage 2: serve the controller with nginx ----
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY docker-entrypoint.d/40-rustdesk-config.sh /docker-entrypoint.d/40-rustdesk-config.sh
RUN chmod +x /docker-entrypoint.d/40-rustdesk-config.sh

COPY web/index.html web/config.js web/main.dart.js web/version.json /usr/share/nginx/html/
COPY web/flutter.js web/flutter_bootstrap.js web/flutter_service_worker.js /usr/share/nginx/html/
COPY web/assets /usr/share/nginx/html/assets
COPY web/canvaskit /usr/share/nginx/html/canvaskit
COPY --from=builder /app/web/js/dist /usr/share/nginx/html/js/dist
# Normalize permissions: the nginx worker must be able to read every file.
RUN chmod -R a+rX /usr/share/nginx/html
EXPOSE 80
