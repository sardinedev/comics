# Node version matches package.json `engines` and .nvmrc.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
WORKDIR /app

# All dependencies, installed from the lockfile. Copying only the manifests keeps
# this layer cached until they change.
FROM base AS build-deps
COPY package.json package-lock.json ./
RUN npm ci

FROM build-deps AS build
COPY . .
RUN npm run build

# Production dependencies only: the same lockfile tree with devDependencies removed.
FROM build-deps AS runtime-deps
RUN npm prune --omit=dev

FROM base AS runtime
ENV HOST=0.0.0.0
ENV PORT=4321
ENV NODE_ENV=production
ENV COVERS_DIR=/app/data/covers

# Mount a volume here so covers survive container replacement (see docs/HOSTING.md).
RUN mkdir -p "$COVERS_DIR"
COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/entrypoint.sh
COPY package.json ./
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

EXPOSE 4321
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
