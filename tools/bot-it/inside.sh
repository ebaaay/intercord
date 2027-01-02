#!/usr/bin/env bash
# usage: unshare --user --map-root-user --net --mount bash inside.sh <folder>
# Runs the bot in a network that has nothing but the front of one host. There is no
# route, no name server and no other interface, so any other connection fails.
set -euo pipefail
dir=$1
here=$(cd "$(dirname "$0")" && pwd)
PATH=$PATH:/usr/sbin:/sbin
ip link set lo up
[[ $(ip -o link | wc -l) == 1 && -z $(ip route) ]]
printf '127.0.0.1 intercord.test\n' >"$dir/hosts"
mount --bind "$dir/hosts" /etc/hosts
coproc front { env -u BOT_TOKEN node "$here/front.mjs" "$dir"; }
read -r line <&"${front[0]}"
[[ $line == front ]]
export NODE_EXTRA_CA_CERTS=$dir/cert.pem
exec node "$here/bot.mjs"
