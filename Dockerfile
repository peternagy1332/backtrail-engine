# syntax=docker/dockerfile:1
#
# The Backtrail engine on its own: built from this folder alone, so it can
# be published as its own repository (AGPL-3.0) without the rest of the
# monorepo. It needs no database, no secrets besides ENGINE_TOKEN and no
# outbound network: run it on an internal network with egress blocked.
FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY package.json ./
RUN bun install --production
COPY LICENSE README.md ./
COPY src ./src
ENV NODE_ENV=production PORT=8080
USER bun
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
    CMD bun -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["bun", "src/server.ts"]
