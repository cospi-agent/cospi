# cospi 容器镜像(issue: Docker 启动面)。两用:
#   docker build -t cospi .                         # 从源码 workspace 构建(推荐开发/测试)
#   docker build -t cospi --build-arg FROM_NPM=1 .  # 从 npm 装机 @cospi/cli(发布态验收)
# 运行(首启自举 create + 前台 daemon):
#   docker run -d -p 3470:3470 -v cospi-state:/data -e COSPI_TEMPLATE=personal cospi
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json ./
COPY packages ./packages
COPY plugins ./plugins
COPY tools ./tools
RUN pnpm install --frozen-lockfile --prefer-offline && pnpm --filter @cospi/webview build && node tools/build-packages.mjs

FROM node:24-bookworm-slim AS runtime
ARG FROM_NPM=0
ENV COSPI_HOME=/data
WORKDIR /opt/cospi
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --from=build /tmp/cospi-publish /tmp/cospi-publish
RUN chmod +x /usr/local/bin/entrypoint.sh \
  && if [ "$FROM_NPM" = "1" ]; then npm i -g @cospi/cli --registry https://registry.npmjs.org; \
     else npm i -g --install-links /tmp/cospi-publish/cospi-core /tmp/cospi-publish/cospi-repofs /tmp/cospi-publish/cospi-plugin /tmp/cospi-publish/cospi-kernel /tmp/cospi-publish/cospi-modelgw /tmp/cospi-publish/cospi-channel /tmp/cospi-publish/cospi-router /tmp/cospi-publish/cospi-mcp /tmp/cospi-publish/cospi-webview /tmp/cospi-publish/cospi-magpie-plugin /tmp/cospi-publish/cospi-cli; fi \
  && rm -rf /tmp/cospi-publish
VOLUME ["/data"]
EXPOSE 3470
HEALTHCHECK --interval=15s --timeout=5s --retries=8 CMD node -e "fetch('http://127.0.0.1:3470/admin/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
