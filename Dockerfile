# 多阶段：构建前端 → 运行时（Playwright 官方镜像自带 Chromium 依赖）
FROM node:24-slim AS build
RUN corepack enable && npm i -g pnpm@12.11.2
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY apps ./apps
RUN pnpm --filter @cpr-tool/web build

FROM mcr.microsoft.com/playwright:v1.65.1-noble AS runtime
RUN npm i -g pnpm@12.11.2
WORKDIR /app
ENV NODE_ENV=production TOOL_HOST=0.0.0.0 TOOL_PORT=3210 DB_PATH=/data/cpr-tool.db
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @cpr-tool/server...
COPY apps/server ./apps/server
COPY --from=build /app/apps/server/public ./apps/server/public
VOLUME /data
EXPOSE 3210
CMD ["pnpm", "--filter", "@cpr-tool/server", "start"]
