# syntax=docker/dockerfile:1
FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS bun
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
    && rm -rf /var/lib/apt/lists/* && ln -s bun /usr/local/bin/bunx \
    && install -d -o node -g node -m 0700 /data /workspace /snapshot
WORKDIR /opt/efp
ENV BUN_NO_ENV_FILE=1 HUSKY=0 ELECTRON_SKIP_BINARY_DOWNLOAD=1
# git archive records the checkout SHA in its global tar header. No host .git or local env is copied.
RUN --mount=type=bind,source=source.tar,target=/tmp/source.tar \
    git get-tar-commit-id < /tmp/source.tar > .revision \
    && grep -Eq '^[0-9a-f]{40}$' .revision && tar -xf /tmp/source.tar
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --ignore-scripts && bun run --cwd packages/core fix-node-pty
# The local switch writes a private pointer. Only the runtime group needs to read it in this immutable image.
RUN bun --no-env-file --no-install script/efp/docker/build.ts \
    && chgrp node dist/efp-web/current.json && chmod 0440 dist/efp-web/current.json \
    && npm run build:workflow \
    && test -s packages/app/efp-workflow/dist/index.html \
    && install -m 0755 script/efp/docker/pair.mjs /usr/local/bin/efp-pair \
    && install -m 0755 script/efp/docker/web-status.mjs /usr/local/bin/efp-web-status
ENV NODE_ENV=production HOME=/data XDG_DATA_HOME=/data/share XDG_STATE_HOME=/data/state XDG_CONFIG_HOME=/data/config \
    XDG_CACHE_HOME=/data/cache TMPDIR=/tmp GIT_TERMINAL_PROMPT=0 OPENCODE_DISABLE_AUTOUPDATE=1
USER node
RUN touch /data/.efp
ENTRYPOINT ["/bin/sh","script/efp/docker/start.sh"]

FROM runtime AS web
ENV EFP_CONTAINER_SERVICE=web
RUN test -r dist/efp-web/current.json && test ! -w dist/efp-web/current.json \
    && echo 'EFP Web local workspace' > /workspace/README.md
CMD ["web"]

FROM runtime AS workflow
ENV EFP_CONTAINER_SERVICE=workflow
# Only a new named volume receives this starter repository. A bind mount always hides it.
RUN git init -q -b develop /workspace \
    && echo 'EFP Workflow local sandbox' > /workspace/README.md \
    && git -C /workspace add README.md \
    && git -C /workspace -c user.email=efp@localhost -c user.name=EFP commit -qm 'Initialize local Workflow workspace'
CMD ["workflow"]
