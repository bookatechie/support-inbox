# Compiles on the build machine's own platform; the output runs anywhere
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY src/client/package.json src/client/package-lock.json src/client/
RUN npm ci --no-audit --no-fund && npm ci --prefix src/client --no-audit --no-fund
COPY tsconfig.json ./
COPY src src
RUN npm run build

# Runtime packages include a native module, so they are installed on the target platform
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-alpine
LABEL org.opencontainers.image.source="https://github.com/bookatechie/support-inbox"
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY migrations migrations
RUN mkdir -p data/attachments && chown -R node:node data
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3001}/api/status" || exit 1
CMD ["node", "dist/server/index.js"]
