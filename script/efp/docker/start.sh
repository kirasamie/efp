#!/bin/sh
set -eu
umask 077
node script/efp/docker/workspace-init.mjs "$@"
unset EFP_WORKSPACE_BIND
if [ "$1" = adopt-workspace ]; then exit 0; fi
EFP_REVISION=$(cat /opt/efp/.revision)
export EFP_REVISION
case "$1" in
  web) exec bun --no-env-file --no-install packages/core/script/efp/web/server.ts /workspace --container ;;
  workflow)
    if [ -f /data/routing.json ]; then export EFP_ROUTING_PROFILE_PATH=/data/routing.json; fi
    exec bun --no-env-file --no-install packages/core/script/efp/workflow-container.ts ;;
  *) echo "Expected web or workflow" >&2; exit 64 ;;
esac
