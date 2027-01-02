# syntax=docker/dockerfile:1

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS bun

FROM golang:1.27.1-trixie@sha256:8f58fd67ea075142d947a60e0caa4317746a55118d312f027793d382c7741734 AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY apps/desktop/package.json apps/desktop/
COPY apps/landing/package.json apps/landing/
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
ENV NODE_ENV=production
WORKDIR /app/apps/desktop
RUN bun run setup && bun run codegen && bun --bun furin build --target bun
# The server bundle leaves only parse-torrent out; the lockfile keeps the versions it was tested with.
WORKDIR /runtime
RUN cp /app/bun.lock . \
  && bun -e 'const { dependencies, name, version } = await Bun.file("/app/apps/desktop/package.json").json(); await Bun.write("package.json", JSON.stringify({ dependencies: { "parse-torrent": dependencies["parse-torrent"] }, name, private: true, type: "module", version }))' \
  && bun install --ignore-scripts \
  && rm bun.lock

FROM bun
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /runtime ./
COPY --from=build /app/apps/desktop/.furin/build ./.furin/build
COPY LICENSE.md ./
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/tofu-entrypoint
ENV HOME=/config \
  NODE_ENV=production \
  PORT=3031 \
  TOFU_CONTAINER=1 \
  TOFU_DOWNLOAD_DIR=/data/torrents \
  TOFU_LISTEN_PORT=6881 \
  XDG_DATA_HOME=/config
VOLUME /config
EXPOSE 3031 6881/tcp 6881/udp
# SIGTERM makes the web server wait five seconds for a load balancer before it stops.
STOPSIGNAL SIGINT
HEALTHCHECK --interval=30s --timeout=10s --start-period=2m --start-interval=2s \
  CMD ["bun", "-e", "const { ok } = await fetch(`http://127.0.0.1:${process.env.PORT}/health`); process.exit(ok ? 0 : 1)"]
# A program started by Tofu can leave children behind; the init process collects them.
ENTRYPOINT ["tini", "-s", "--", "tofu-entrypoint"]
CMD ["bun", ".furin/build/bun/server.js"]
