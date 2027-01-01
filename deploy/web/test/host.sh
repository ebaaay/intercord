#!/usr/bin/env bash
# The web server in front of a real community host with real sessions. It changes
# the system, so it only runs on a disposable hosted runner, after
# deploy/host/test/units.sh has removed everything again. Needs nginx, mongosh.
#   sudo deploy/web/test/host.sh BUILD MONGOD NODE
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

build=${1:?usage: host.sh BUILD MONGOD NODE}
mongod=${2:?usage: host.sh BUILD MONGOD NODE}
node=${3:?usage: host.sh BUILD MONGOD NODE}
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../../..")
work=$(mktemp -d)
trap 'status=$?; if ((status)); then systemctl --no-pager -l status intercord-host intercord-web | cut -c1-300 || true; fi; exit $status' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
person() { WEB=1 "$node" "$root/deploy/host/test/people.mjs" "$work/id-key" /etc/intercord-host/host.env "$work/person" "$@"; }
get() {
    curl -sS --max-time 20 -o /dev/null -w '%{http_code}' -H 'Host: community.unregisteredzone' -H 'X-Forwarded-Proto: https' \
        "http://127.0.0.1:418$1"
}
healthy() { [[ $(get /.well-known/communities) == 200 ]]; }
settle() { for _ in {1..300}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }

openssl genpkey -algorithm ed25519 -out "$work/id-key"
openssl pkey -in "$work/id-key" -pubout -outform DER | tail -c 32 >"$work/id-public"
host=("$root/deploy/host/intercord-host.sh") web=("$root/deploy/web/intercord-web.sh")
"${host[@]}" install "$build" "$mongod" >/dev/null
"${host[@]}" setup https://community.unregisteredzone https://id.unregisteredzone "$work/id-public" >/dev/null
script -qec "'${host[0]}' mongo --init --name 'Retro Games' --join open" /dev/null | tr -d '\r' >"$work/said"
code=$(sed -nE 's/^    ([A-Za-z0-9_-]{43})$/\1/p' "$work/said")
"${web[@]}" behind CF-Connecting-IP community=community.unregisteredzone >/dev/null
systemctl start intercord-host intercord-web
settle healthy || fail 'no answer through the web server'

person join "$code"
person post 'through the web server'
person read 'through the web server'
is() { # EXPECTED WHAT SAID
    [[ $3 == "$1" ]] || fail "$2: $3"
    echo "$2: $3"
}
is '200 after the file' 'a member' "$(person upload)"
is '401 before the file' 'no session' "$(person upload none)"
is '401 before the file' 'a made-up session' "$(person upload "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d =)")"
is '401 before the file' 'not even a session' "$(person upload '../../health')"
systemctl stop intercord-host
is '503 before the file' 'a member while the gateway is stopped' "$(person upload)"
is 503 'a page while the gateway is stopped' "$(get /.well-known/communities)"
systemctl start intercord-host
settle healthy || fail 'no answer after a stop of the gateway'
# The database keeps the sessions, so a stop signs nobody out.
is '200 after the file' 'a session from before the stop' "$(person upload)"
person resume
person read 'through the web server'
is '200 after the file' 'the same member afterwards' "$(person upload)"

"${web[@]}" remove >/dev/null
"${host[@]}" remove >/dev/null
"${host[@]}" delete-data https://community.unregisteredzone >/dev/null
rm -rf -- "${work:?}"
echo 'All checks passed.'
