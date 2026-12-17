# syntax=docker/dockerfile:1
#
# RustDesk Web Controller
# Builds the TypeScript session core and serves the browser controller with nginx.
#
# PREREQUISITE — the Flutter Web UI (main.dart.js) is NOT built by this image.
# It is built separately from the RustDesk client with `flutter build web`.
# Copy the resulting main.dart.js into web/ before running `docker build`.
# See README.md ("Building the Flutter Web UI").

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
COPY web/index.html /usr/share/nginx/html/index.html
COPY --from=builder /app/web/js/dist /usr/share/nginx/html/js/dist
COPY web/main.dart.js /usr/share/nginx/html/main.dart.js
EXPOSE 80