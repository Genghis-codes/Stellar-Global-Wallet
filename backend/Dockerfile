# syntax=docker/dockerfile:1
#
# Build context is the REPO ROOT, not backend/ (see `build.context: .` in
# ../docker-compose.yml): the backend is an npm workspace and imports
# @globe-wallet/sdk, the generated contract bindings and
# @stellar-global-wallet/types from packages/.

FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages ./packages
COPY backend/package.json ./backend/package.json
RUN npm ci

# The backend loads the SDK and bindings from their dist/ output.
RUN npm run build:packages

# Demo-seeding runner (docker-compose `seed` service). It reuses the built
# workspace dependencies but skips `tsc` so seeding the local stack does not
# depend on the backend compile step.
FROM deps AS seed
COPY backend ./backend
CMD ["npm", "run", "seed:demo", "--workspace", "backend"]

FROM deps AS build
COPY backend ./backend
RUN npm run build --workspace backend

FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages ./packages
COPY backend/package.json ./backend/package.json
RUN npm ci --omit=dev

COPY --from=build /app/packages/bindings/globe-wallet/dist ./packages/bindings/globe-wallet/dist
COPY --from=build /app/packages/sdk/dist ./packages/sdk/dist
COPY --from=build /app/backend/dist ./backend/dist
# Curated verified-asset lists (#54), read at runtime from backend/data.
COPY backend/data ./backend/data
# Served at /api/openapi.json and /api/docs when ENABLE_API_DOCS=true (#16).
COPY backend/openapi.yaml ./backend/openapi.yaml

EXPOSE 4000
CMD ["node", "backend/dist/index.js"]
