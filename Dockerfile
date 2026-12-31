FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY src/client/package.json src/client/package-lock.json src/client/
RUN npm ci --no-audit --no-fund && npm ci --prefix src/client --no-audit --no-fund
COPY tsconfig.json ./
COPY src src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY migrations migrations
RUN mkdir -p data/attachments && chown -R node:node data
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3001}/api/status" || exit 1
CMD ["node", "dist/server/index.js"]
