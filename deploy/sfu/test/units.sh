#!/usr/bin/env bash
# The voice service beside a real community host and the private link of the relay,
# as docs/voice-turn.md describes. It changes the system, so it only runs on a
# disposable hosted runner, after deploy/host/test/units.sh has removed everything
# again. Needs mongosh, nftables and iproute2.
#   sudo deploy/sfu/test/units.sh BUILD MONGOD SFU
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

build=${1:?usage: units.sh BUILD MONGOD SFU}
mongod=${2:?usage: units.sh BUILD MONGOD SFU}
program=${3:?usage: units.sh BUILD MONGOD SFU}
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../../..")
work=$(mktemp -d)
# shellcheck disable=SC2154 # It is assigned in here.
trap 'status=$?; if ((status)); then systemctl --no-pager -l status intercord-sfu intercord-turn-link | cut -c1-300 || true; journalctl --no-pager -n 40 -u intercord-sfu -u intercord-host; fi; exit $status' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
refused() { # TEXT COMMAND...
    local text=$1
    shift
    if "$@" >"$work/refused" 2>&1; then fail "not refused: $*"; fi
    grep -F -- "$text" "$work/refused" >/dev/null || fail "another reason: $(cat "$work/refused")"
}
settle() { for _ in {1..200}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }
show() { systemctl show -p "$1" --value intercord-sfu; }
main_pid() { show MainPID; }
host=("$root/deploy/host/intercord-host.sh") sfu=("$root/deploy/sfu/intercord-sfu.sh")
socket=/run/intercord-sfu/control.sock

echo '== it needs the host and the relay'
refused 'Set up the community' "${sfu[@]}" install "$program"
openssl genpkey -algorithm ed25519 -out "$work/id-key"
openssl pkey -in "$work/id-key" -pubout -outform DER | tail -c 32 >"$work/id-public"
"${host[@]}" install "$build" "$mongod" >/dev/null
"${host[@]}" setup https://community.unregisteredzone https://id.unregisteredzone "$work/id-public" >/dev/null
# --init shows the invite only on a terminal.
script -qec "'${host[0]}' mongo --init --name 'Retro Games' --join open" /dev/null >"$work/said" </dev/null
refused 'Set up the relay' "${sfu[@]}" install "$program"

# The link of docs/voice-turn.md, without coturn itself. voice-turn.yml has that.
useradd --system --no-create-home --shell /usr/sbin/nologin intercord-turn
install -d -m 755 /opt/intercord-turn /etc/intercord-turn
install -m 755 "$root/deploy/coturn/intercord-turn.sh" /opt/intercord-turn/
install -m 644 "$root/deploy/coturn/turn.env.example" /etc/intercord-turn/turn.env
install -m 644 "$root/deploy/intercord-turn-link.service" /etc/systemd/system/
openssl rand -hex 32 >"$work/secret"
install -o intercord-host -m 400 "$work/secret" /etc/intercord-turn/gateway-secret
refused 'is not a built program' "${sfu[@]}" install "$work/secret"
"${sfu[@]}" install "$program"
systemd-analyze verify /etc/systemd/system/intercord-sfu.service
[[ $(stat -c '%a %U' /etc/intercord-sfu/config.json /opt/intercord-sfu/intercord-sfu | sort -u | xargs) == '644 root 755 root' ]] ||
    fail 'somebody else can change the program or its settings'
# What the gateway signs with must fit what the service checks with. The gateway's
# own words are compared, and below it connects.
grep -F "\"gateway_uid\": $(id -u intercord-host)," /etc/intercord-sfu/config.json >/dev/null || fail 'another user may connect'

echo '== it runs in the network of the relay only, as nobody else'
systemctl enable --quiet --now intercord-sfu
settle test -S $socket || fail 'there is no socket'
systemctl is-active --quiet intercord-turn-link || fail 'it runs without the link'
pid=$(main_pid)
[[ $(stat -c '%U %G' "/proc/$pid") == 'intercord-sfu intercord-voice' ]] || fail 'it runs as the wrong user'
grep -E '^Cap(Eff|Prm|Bnd|Amb):\s+0+$' -c "/proc/$pid/status" | grep -x 4 >/dev/null || fail 'it has capabilities'
grep -E '^NoNewPrivs:\s+1$' "/proc/$pid/status" >/dev/null || fail 'it may gain rights'
[[ $(readlink "/proc/$pid/ns/net") == "net:[$(stat -Lc %i /run/netns/intercord-sfu)]" ]] || fail 'it is in another network'
[[ $(nsenter -t "$pid" -n ip -br address show scope global | xargs) == *'icsfu0'*'10.213.77.2 peer 10.213.77.1/32' ]] || fail 'it has other addresses'
[[ -z $(nsenter -t "$pid" -n ip route show default) ]] || fail 'it has a way out'
[[ $(nsenter -t "$pid" -n ss -Hlnu | awk '{ print $4 }') == 10.213.77.2:3479 && -z $(nsenter -t "$pid" -n ss -Hlnt) ]] || fail 'it listens somewhere else'
systemd-analyze security --no-pager --threshold=20 intercord-sfu >/dev/null || fail "the sandbox is weaker than it was: $(systemd-analyze security --no-pager intercord-sfu | tail -n 1)"
allowed=" $(show SystemCallFilter) "
[[ $allowed == *' socket '* && $allowed != *io_uring* ]] || fail 'it may use io_uring'
[[ $((16#$(cat "/proc/$pid/coredump_filter"))) == 0 && $(show MemorySwapMax) == 0 && $(show LimitCORE) == 1 ]] || fail 'a crash or swap writes the sound of calls to disk'
[[ $(show MemoryMax) == $((256 * 1024 * 1024)) && $(show TasksMax) == 8 && $(show LimitNOFILE) == 64 ]] || fail 'a limit is missing'
for folder in /etc/intercord-host /etc/intercord-turn /var/lib/intercord-host; do
    [[ -n $(ls -A "$folder") ]] || fail "$folder is empty, so this shows nothing"
    [[ -z $(ls -A "/proc/$pid/root$folder") ]] || fail "it sees $folder"
done
# They would carry a question to the internet for it.
[[ -S /run/systemd/resolve/io.systemd.Resolve ]] || fail 'this system has no resolver, so this shows nothing'
for path in /run/systemd/resolve /run/snapd.socket; do
    [[ ! -e $path || $(stat -c %a "/proc/$pid/root$path") == 0 ]] || fail "it can ask $path"
done
[[ -s /proc/$pid/root/etc/intercord-sfu/config.json ]] || fail 'it does not even see its settings, so this shows nothing'

echo '== only the gateway gets in'
cat >"$work/knock.py" <<'PY'
import json, socket, struct, sys
link = socket.socket(socket.AF_UNIX)
link.settimeout(3)
try:
    link.connect(sys.argv[1])
    head = link.recv(4)
    print(json.loads(link.recv(struct.unpack(">I", head)[0]))["type"] if head else "closed")
except OSError as error:
    print(type(error).__name__)
PY
chmod 755 "$work" && chmod 644 "$work/knock.py"
knock() { runuser -u "$1" -- python3 "$work/knock.py" $socket; }
[[ $(stat -c '%a %U %G' /run/intercord-sfu | xargs) == '750 intercord-sfu intercord-voice' ]] || fail 'others may enter the folder of the socket'
[[ $(getent group intercord-voice | cut -d: -f4) == intercord-host ]] || fail 'somebody else is in the group of the socket'
[[ $(knock intercord-host) == hello ]] || fail 'the gateway does not get in'
[[ $(knock nobody) == PermissionError ]] || fail 'another user gets in'
# Also a member of the group who is not the gateway.
usermod -aG intercord-voice intercord-turn
[[ $(knock intercord-turn) == closed ]] || fail 'another user of the group gets in'
gpasswd -d intercord-turn intercord-voice >/dev/null

echo '== the real gateway connects, and again after every restart'
cat >>/etc/intercord-host/host.env <<'ENV'
INTERCORD_TURN_URLS=turn:turn.unregisteredzone:3478?transport=udp
INTERCORD_TURN_SECRET_FILE=/etc/intercord-turn/gateway-secret
INTERCORD_SFU_SOCKET=/run/intercord-sfu/control.sock
ENV
since=$(date +%s)
connected() { journalctl --sync; [[ $(journalctl --no-pager -o cat -u intercord-sfu --since "@$since" | grep 'the gateway ' | tail -n 1) == *'the gateway connected'* ]]; }
systemctl start intercord-host
settle connected || fail 'the gateway does not connect'
# It says so when a setting of the relay or its secret is not what it needs.
if journalctl --no-pager -o cat -u intercord-host --since "@$since" | grep 'Voice is off'; then fail 'the gateway does not take the settings of the guide'; fi
for how in KILL ABRT; do
    pid=$(main_pid)
    sleep 1
    since=$(date +%s)
    kill "-$how" "$pid"
    settle connected || fail "the gateway does not connect after SIG$how"
    [[ $(main_pid) != "$pid" ]] || fail 'it is the same process'
done
pid=$(main_pid)
sleep 1
since=$(date +%s)
systemctl restart intercord-turn-link
settle connected || fail 'it does not come back with the link'
[[ $(main_pid) != "$pid" && $(readlink "/proc/$(main_pid)/ns/net") == "net:[$(stat -Lc %i /run/netns/intercord-sfu)]" ]] || fail 'it stayed in the network of the earlier link'
echo '== an update keeps the settings and comes up'
sleep 1
since=$(date +%s)
before=$(cat /etc/intercord-sfu/config.json)
"${sfu[@]}" install "$program"
settle connected || fail 'it does not come back after an update'
[[ $(cat /etc/intercord-sfu/config.json) == "$before" ]] || fail 'an update changed the settings'

echo '== nothing of it stays without the link'
systemctl stop intercord-turn-link
settle test ! -e $socket || fail 'the socket outlived the link'
[[ $(show ActiveState) == inactive ]] || fail 'it runs without the link'
# By hand, after a stop or a mistake in its settings, the link starts alone.
sleep 1
since=$(date +%s)
systemctl start intercord-turn-link
settle connected || fail 'it does not start again with the link'
"${sfu[@]}" remove
systemctl stop intercord-turn-link
for left in /opt/intercord-sfu /etc/intercord-sfu /etc/systemd/system/intercord-sfu.service /etc/systemd/system/*.wants/intercord-sfu.service /run/intercord-sfu; do
    [[ ! -e $left ]] || fail "$left is still there"
done
if getent passwd intercord-sfu || getent group intercord-voice; then fail 'its user or group is still there'; fi
"${host[@]}" remove >/dev/null
"${host[@]}" delete-data https://community.unregisteredzone >/dev/null
rm -rf -- /etc/systemd/system/intercord-turn-link.service /opt/intercord-turn /etc/intercord-turn "${work:?}"
userdel intercord-turn
systemctl daemon-reload
echo 'All checks passed.'
