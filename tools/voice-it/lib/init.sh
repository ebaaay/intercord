#!/usr/bin/env bash
# Runs inside the namespaces. Everything written here is in memory and disappears with them.
set -euo pipefail
mount -t tmpfs -o size=256m,mode=700 tmpfs /run
mkdir /run/work /run/tmp
if [[ "$2" == real-sfu ]]; then chmod 0711 /run /run/work; fi
# Chromium keeps shared memory and scratch files here. In the host's /tmp they would outlive a kill.
export TMPDIR=/run/tmp
node "$1" "$2" /run/work
