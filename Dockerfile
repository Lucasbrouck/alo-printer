# Stage 1: Build shared + broker TypeScript packages
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json ./shared/package.json
COPY broker/package.json ./broker/package.json
COPY agent/package.json ./agent/package.json
COPY desktop/package.json ./desktop/package.json

RUN npm ci --workspace=shared --workspace=broker --include-workspace-root

COPY shared ./shared
COPY broker ./broker

RUN npm run build --workspace=shared && npm run build --workspace=broker

# Stage 2: Minimal production runtime for Alô Printer Broker + Web Console
FROM node:22-slim AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/package.json
COPY broker/package.json ./broker/package.json
COPY agent/package.json ./agent/package.json
COPY desktop/package.json ./desktop/package.json

RUN npm ci --omit=dev --workspace=shared --workspace=broker

COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/broker/dist ./broker/dist
COPY web-demo ./web-demo

EXPOSE 4000

CMD ["node", "broker/dist/index.js"]
