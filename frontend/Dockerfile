# ── Stage: development ────────────────────────────────────────────────────────
# Node 26 (Active LTS). Tag + digest pin; Renovate updates both together.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS dev
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
EXPOSE 5173
CMD ["npm", "run", "dev", "--", "--host"]

# ── Stage: build ──────────────────────────────────────────────────────────────
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ARG VITE_CONTRACT_ID
ARG VITE_RPC_URL
ARG VITE_NETWORK_PASSPHRASE
ARG VITE_API_URL
ARG VITE_CDN_URL
RUN npm run build

# ── Stage: production (serve built assets) ────────────────────────────────────
# nginx:alpine pinned by digest; Renovate keeps the digest current.
FROM nginx:alpine@sha256:fb4658584bd9a916ffb6f6e365f97c25cfdb2923801f551ea08356e695f14ff7 AS prod
# Run as the image's built-in unprivileged `nginx` user (uid/gid 101) on 8080.
# A non-root master cannot bind ports < 1024 or write root-owned paths, so drop
# the `user` directive, move the pid file to /tmp, and give nginx its cache dir.
# In Kubernetes the root filesystem is read-only and /tmp, /var/cache/nginx and
# /var/run are emptyDir mounts (k8s/frontend-deployment.yaml).
RUN sed -i -e '/^user[[:space:]]/d' -e 's#^pid[[:space:]].*#pid /tmp/nginx.pid;#' /etc/nginx/nginx.conf \
 && chown -R nginx:nginx /var/cache/nginx
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.prod.conf /etc/nginx/conf.d/default.conf
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:8080/healthz || exit 1
