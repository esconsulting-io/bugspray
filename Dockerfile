# syntax=docker/dockerfile:1
FROM node:22.22.2-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN corepack enable \
  && corepack prepare pnpm@11.1.2 --activate \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates dumb-init ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
RUN pnpm exec playwright install --with-deps chromium \
  && chmod -R a+rX /ms-playwright \
  && rm -rf /var/lib/apt/lists/*

COPY . .
RUN pnpm build \
  && pnpm prune --prod \
  && mkdir -p /data \
  && chown node:node /data

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3737
ENV QA_SUITE_DATA_DIR=/data

USER node
VOLUME ["/data"]
EXPOSE 3737

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3737)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["dumb-init", "--", "node", "node_modules/tsx/dist/cli.mjs", "apps/server/src/index.ts"]
