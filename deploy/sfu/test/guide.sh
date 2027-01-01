#!/usr/bin/env bash
# Runs the commands of docs/voice-turn.md as they are written there: install the relay and the voice service beside a real
# community host, switch voice on, off, and remove everything. It changes the system, so it only runs on a disposable
# hosted runner, after the other tests have removed everything again. Needs mongosh, nftables and iproute2.
# Not run: the builds, which the caller has done, the change of systemd-networkd, and what the guide asks for outside.
#   sudo deploy/sfu/test/guide.sh BUILD MONGOD SFU COTURN
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

usage='usage: guide.sh BUILD MONGOD SFU COTURN'
build=${1:?$usage} mongod=${2:?$usage} program=${3:?$usage} coturn=${4:?$usage}
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../../..")
work=$(mktemp -d)
failed=
set -E
trap 'failed="line $LINENO: $BASH_COMMAND"' ERR
trap 'status=$?; if ((status)); then cat "$work/said" || true; journalctl --no-pager -n 30 -u intercord-sfu -u intercord-host -u intercord-turn -u intercord-turn-link | cut -c1-300; echo "FAILED: $failed" >&2; fi; exit $status' EXIT
# guide-lib.sh calls this.
# shellcheck disable=SC2317,SC2329
fail() { failed=$*; echo "FAILED: $*" >&2; exit 1; }
here=/home/you/intercord
host=$here/deploy/host/intercord-host.sh
# shellcheck source=../../host/test/guide-lib.sh
. "$root/deploy/host/test/guide-lib.sh"
page() { block voice-turn.md root "$@"; }
settle() { for _ in {1..100}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }

# What the community says about voice to everybody, or "none".
offers() {
    local id
    answers || fail 'the host does not answer'
    id=$(sed -n 's/^INTERCORD_COMMUNITY_ID=//p' /etc/intercord-host/host.env)
    curl -fsS --retry 10 --retry-delay 1 --retry-all-errors --unix-socket /run/intercord-gateway/web.sock -H 'Host: community.example' \
        -H 'X-Forwarded-Proto: https' "http://localhost/v1/communities/$id" | python3 -c '
import json, sys
print(json.dumps(json.load(sys.stdin).get("voiceChat", "none"), sort_keys=True))'
}
exact='{"audioOnly": true, "encryption": "dtls-srtp", "transport": "sfu", "version": 1}'
listens() { [[ -n $(ss -Hln "$1" "src $address:$2") ]]; }

echo '== a community host without voice'
useradd --create-home --shell /bin/bash you
mkdir -p $here/services/sfu/target/release /path/to
cp -r "$root/deploy" $here/
cp "$program" $here/services/sfu/target/release/intercord-sfu
cp -r "$coturn" /path/to/coturn-build
openssl genpkey -algorithm ed25519 -out "$work/id-key"
openssl pkey -in "$work/id-key" -pubout -outform DER | tail -c 32 >"$work/id-public"
"$host" install "$build" "$mongod" >/dev/null
"$host" setup https://community.example https://id.example "$work/id-public" community >/dev/null
script -qec "'$host' mongo --init --name 'Retro Games' --join open" /dev/null </dev/null >/dev/null
systemctl start intercord-host
[[ $(offers) == '"none"' ]] || fail 'a host without voice offers it'
before=$(cat /etc/intercord-host/host.env)

echo '== the installation'
page 'useradd --system'
# The guide asks for these by hand. The address stands in for the public one, and the certificate for that of a CA.
address=10.99.1.1
ip link add icpublic type dummy
ip address add $address/24 dev icpublic
ip link set icpublic up
sed -i "s/^INTERCORD_TURN_LISTEN=.*/INTERCORD_TURN_LISTEN=$address/" /etc/intercord-turn/turn.env
page '(umask 077; openssl rand'
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=turn.example.org \
    -keyout $here/privkey.pem -out $here/fullchain.pem 2>/dev/null
# Its last line reloads the relay, which does not run before the first certificate is there.
if page 'install -m 640 -g intercord-turn'; then fail 'the relay was running already'; fi
[[ $(stat -c '%a %G' /etc/intercord-turn/tls/{cert,key}.pem | sort -u) == '640 intercord-turn' ]] || fail 'the relay cannot read its certificate'
page 'systemctl start intercord-turn'
page 'deploy/sfu/intercord-sfu.sh install'
systemctl restart intercord-host
[[ $(offers) == '"none"' ]] || fail 'the installation alone switched voice on'

echo '== switched on'
page 'systemctl enable --now intercord-turn-link'
for port in '-u 3478' '-t 3478' '-t 5349'; do
    # shellcheck disable=SC2086
    settle listens $port || fail "the relay does not listen: $port"
done
page 'cat >>/etc/intercord-host/host.env'
[[ $(offers) == "$exact" ]] || fail "it offers $(offers)"
connected() { journalctl --sync; page 'journalctl --no-pager'; grep 'the gateway ' "$work/said" | tail -n 1 | grep 'the gateway connected'; }
settle connected || fail 'the gateway does not connect to the voice service'
if grep 'Voice is off' "$work/said"; then fail 'the gateway does not take the settings'; fi
# The service is away, now and when the gateway starts. The community goes on offering calls.
systemctl stop intercord-sfu
[[ $(offers) == "$exact" ]] || fail 'a stop of the voice service takes voice away'
systemctl restart intercord-host
[[ $(offers) == "$exact" ]] || fail 'without the voice service the gateway starts without voice'
systemctl start intercord-sfu
settle connected || fail 'the gateway does not connect later'
# One setting too few.
sed -i.whole '/^INTERCORD_TURN_SECRET_FILE=/d' /etc/intercord-host/host.env
systemctl restart intercord-host
[[ $(offers) == '"none"' ]] || fail 'half the settings switch voice on'
journalctl --sync
journalctl --no-pager -n 30 -o cat -u intercord-host | grep 'Voice is off' >/dev/null || fail 'the gateway does not say why'
# The guide warns that a path which cannot be one keeps the whole gateway from starting.
cp /etc/intercord-host/host.env.whole /etc/intercord-host/host.env
sed -i 's|^INTERCORD_SFU_SOCKET=/|INTERCORD_SFU_SOCKET=|' /etc/intercord-host/host.env
systemctl restart intercord-host || true
refused() { journalctl --sync; journalctl --no-pager -n 60 -o cat -u intercord-host | grep 'invalid or incomplete membership configuration'; }
settle refused || fail 'the gateway does not refuse a wrong path of the voice service'
if curl -fsS -o /dev/null --unix-socket /run/intercord-gateway/web.sock http://localhost/health 2>/dev/null; then fail 'the gateway runs with a wrong path'; fi
mv /etc/intercord-host/host.env.whole /etc/intercord-host/host.env
systemctl stop intercord-host
systemctl reset-failed intercord-host || true
systemctl start intercord-host

echo '== switched off'
[[ $(offers) == "$exact" ]] || fail 'the whole settings do not switch it on again'
page "sed -i -E '/^INTERCORD_"
[[ $(offers) == '"none"' ]] || fail 'it is still on'
[[ $(cat /etc/intercord-host/host.env) == "$before" ]] || fail 'switching off changed another setting'
page 'systemctl disable --now intercord-sfu intercord-turn'
if listens -u 3478 || listens -t 3478 || listens -t 5349; then fail 'the relay still listens'; fi
if systemctl is-enabled --quiet intercord-sfu || systemctl is-enabled --quiet intercord-turn; then fail 'it would start again with the host'; fi
[[ ! -e /run/netns/intercord-sfu ]] || fail 'the private link is still there'

echo '== removed'
page 'deploy/sfu/intercord-sfu.sh remove'
page 'rm /etc/systemd/system/intercord-turn.service'
[[ -z $(find /etc /opt -name '*intercord-turn*' -o -name '*intercord-sfu*') ]] || fail 'something is left'
[[ $(offers) == '"none"' ]] || fail 'the host does not go on without it'
"$host" remove >/dev/null
"$host" delete-data https://community.example >/dev/null
ip link delete icpublic
userdel -r you 2>/dev/null
rm -rf -- /path/to/coturn-build "${work:?}"
echo 'The commands of the guide worked.'
