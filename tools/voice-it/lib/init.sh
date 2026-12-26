#!/usr/bin/env bash
# Runs inside the namespaces. Everything written here is in memory and disappears with them.
set -euo pipefail
mount -t tmpfs -o size=256m,mode=700 tmpfs /run
mkdir /run/work
node "$1" "$2" /run/work
