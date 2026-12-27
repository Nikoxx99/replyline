# syntax=docker/dockerfile:1
FROM node:26-alpine AS build
WORKDIR /app
ENV PNPM_HOME=/pnpm PATH="/pnpm/bin:$PATH"
RUN wget -qO /tmp/install-pnpm.sh https://get.pnpm.io/install.sh \
  && ENV=/root/.shrc SHELL=/bin/sh PNPM_VERSION=12.16.1 sh /tmp/install-pnpm.sh
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN --mount=type=cache,target=/cache/pnpm pnpm install --frozen-lockfile --store-dir=/cache/pnpm
COPY src ./src
COPY scripts/build.mjs ./scripts/build.mjs
RUN pnpm build

FROM alpine:3.25
RUN apk add --no-cache nodejs ca-certificates \
  && addgroup -g 1000 -S replyline \
  && adduser -u 1000 -S replyline -G replyline \
  && ln -s /app/dist/cli/index.js /usr/local/bin/replyline
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=replyline:replyline /app/dist ./dist
COPY --chown=replyline:replyline migrations ./migrations
COPY --chown=replyline:replyline examples ./examples
COPY --chown=replyline:replyline package.json ./
USER replyline
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/cli/index.js", "serve"]
