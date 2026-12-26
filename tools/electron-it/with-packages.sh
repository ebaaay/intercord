#!/bin/bash
# with-packages.sh <folder> <command...>
# Runs a command as if the Debian packages unpacked in <folder> were installed. It needs no root:
# the packages are laid over /usr and /etc in a private namespace that ends with the command.
set -euo pipefail
root=$(realpath "$1"); shift
test -d "$root/usr" && test -d "$root/etc"
export root uid=$(id -u) gid=$(id -g)
exec unshare --map-root-user --mount bash -c '
  set -e
  mount -t overlay overlay -o "lowerdir=/usr:$root/usr" /usr
  mount -t overlay overlay -o "lowerdir=/etc:$root/etc" /etc
  exec unshare --user --map-user="$uid" --map-group="$gid" "$@"
' bash "$@"
