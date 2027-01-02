#!/bin/sh
set -eu

# Every peer and open file takes a descriptor, and the usual limit is 1024.
limit=$(ulimit -H -n)
if [ "$limit" = unlimited ] || [ "$limit" -gt 65536 ]; then
  limit=65536
fi
ulimit -S -n "$limit"
umask "${UMASK:-022}"

# Without a mount, files land in the layer of this container and go away with it.
folder=$TOFU_DOWNLOAD_DIR
while [ ! -e "$folder" ]; do
  folder=$(dirname "$folder")
done
if [ "$(stat -c %d "$folder")" = "$(stat -c %d /)" ]; then
  echo "Warning: $TOFU_DOWNLOAD_DIR is not on a volume. Files saved there are lost when this container is recreated." >&2
fi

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
if [ "${#PUID}" -gt 9 ] || [ "${#PGID}" -gt 9 ]; then
  echo "PUID and PGID must have 9 digits or fewer" >&2
  exit 1
fi

# Folders mounted below /config belong to someone else, even on the same disk: skip every mount point.
own_config() (
  set --
  while read -r _ _ _ _ target _; do
    case "$target" in
      /config/*)
        # find reads the path as a pattern, so the characters of a pattern are escaped.
        path=$(printf '%b' "$target" | sed 's/[][*?\\]/\\&/g')
        set -- "$@" -path "$path" -prune -o
        ;;
    esac
  done </proc/self/mountinfo
  find /config "$@" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h "$PUID:$PGID" {} +
)

mkdir -p /config
own_config
# Only a missing download folder is created here; existing media keeps its owner.
if [ ! -e "$TOFU_DOWNLOAD_DIR" ]; then
  install -d -o "$PUID" -g "$PGID" "$TOFU_DOWNLOAD_DIR"
fi

exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups --no-new-privs "$@"
