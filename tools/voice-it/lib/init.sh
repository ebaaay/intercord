#!/usr/bin/env bash
# Runs inside the namespaces. Everything written here is in memory and disappears with them.
set -euo pipefail
mount -t tmpfs -o size=256m,mode=700 tmpfs /run
mkdir /run/work /run/tmp
if [[ "$2" == real-sfu || "$2" == client ]]; then chmod 0711 /run /run/work; fi
if [[ "$2" == client ]]; then
    # The relay needs a user of its own, a name that leads to it, and Chromium a folder for its policies. Only this run sees them.
    mkdir -m 0755 /run/etc
    for name in passwd hosts; do cp "/etc/$name" "/run/etc/$name"; chmod 0644 "/run/etc/$name"; done
    echo "intercord-turn:x:$VOICE_IT_TURN_USER:$VOICE_IT_TURN_USER::/nonexistent:/usr/sbin/nologin" >>/run/etc/passwd
    # Chromium asks for the relay with a dot at the end when it uses UDP. DNS takes both, this file only what it says.
    echo "$VOICE_IT_ADDRESS turn.intercord.test turn.intercord.test. intercord.test" >>/run/etc/hosts
    for name in passwd hosts; do mount --bind "/run/etc/$name" "/etc/$name"; done
    mount -t tmpfs -o mode=755 tmpfs /etc/opt
fi
# Chromium keeps shared memory and scratch files here. In the host's /tmp they would outlive a kill.
export TMPDIR=/run/tmp
# Its crash reporter writes to the home folder and stops Chromium if it cannot, for example after a run as root.
export HOME=/run/tmp
unset XDG_CONFIG_HOME
node "$1" "$2" /run/work
