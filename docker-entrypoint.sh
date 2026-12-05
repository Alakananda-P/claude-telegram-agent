#!/bin/sh
set -eu
umask 077
# Root steps use only root-owned system folders; the worker-writable
# folders come back only after root is dropped.
AGENT_PATH="${AGENT_PATH:-$PATH}"
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

# Fixed, explicitly scoped mount. Never chown recursively or follow symlinks.
if [ "${DATA_DIR:-/data}" != /data ]; then
  echo 'Container DATA_DIR must be /data.' >&2
  exit 1
fi
for target in /data /data/home /data/claude /data/bot /data/workspaces /data/venv /data/memory; do
  if [ -L "$target" ]; then
    echo 'Refusing symlink at a runtime data directory.' >&2
    exit 1
  fi
  mkdir -p "$target"
  if [ "$(id -u)" = 0 ]; then
    chown node:node "$target"
    chmod 700 "$target"
  fi
done
if [ "$(id -u)" = 0 ]; then
  if [ ! -x /data/venv/bin/python ]; then
    /usr/sbin/gosu node /usr/bin/python3 -m venv /data/venv
  fi
  # Run the signal-forwarding init with the same UID as the worker. Render may
  # restrict CAP_KILL, so a root tini cannot reliably signal a gosu child.
  exec /usr/sbin/gosu node /usr/bin/env PATH="$AGENT_PATH" /usr/bin/tini -g -- "$@"
fi
if [ ! -x /data/venv/bin/python ]; then
  /usr/bin/python3 -m venv /data/venv
fi
exec /usr/bin/env PATH="$AGENT_PATH" /usr/bin/tini -g -- "$@"
