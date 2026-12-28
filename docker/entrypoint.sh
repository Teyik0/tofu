#!/bin/sh
set -eu

# Every peer and open file takes a descriptor, and the usual limit is 1024.
limit=$(ulimit -H -n)
if [ "$limit" = unlimited ] || [ "$limit" -gt 65536 ]; then
  limit=65536
fi
ulimit -S -n "$limit"
umask "${UMASK:-022}"

# A container started with --user already runs as the right account.
if [ "$(id -u)" -ne 0 ]; then
  exec "$@"
fi

PUID=${PUID:-1000}
PGID=${PGID:-1000}
case "$PUID$PGID" in
  *[!0-9]*)
    echo "PUID and PGID must be numbers" >&2
    exit 1
    ;;
esac

mkdir -p /config
find /config \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h "$PUID:$PGID" {} +
# Only a missing download folder is created here; existing media keeps its owner.
if [ ! -e "$TOFU_DOWNLOAD_DIR" ]; then
  install -d -o "$PUID" -g "$PGID" "$TOFU_DOWNLOAD_DIR"
fi

exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups --no-new-privs "$@"
