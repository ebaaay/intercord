#!/usr/bin/env bash
# Relay test with a real coturn, the shipped configuration and the gateway's own
# credentials, in network namespaces that disappear with the test.
#   deploy/coturn/test/run.sh TURNSERVER
# TURNSERVER is the binary from deploy/coturn/build.sh. As a normal user it needs
# unprivileged user namespaces. As root it also checks that other local users
# cannot reach the SFU.
set -euo pipefail

here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
root=$(readlink -f -- "$here/../../..")

if [[ ${1:-} != --inside ]]; then
    binary=$(readlink -e -- "${1:?usage: run.sh TURNSERVER}")
    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT
    install -D -m 755 "$binary" "$work/bin/turnserver"
    install -m 755 "$here/../intercord-turn.sh" "$here/../turnserver.conf" "$work/bin/"
    openssl rand -hex 32 >"$work/secret"
    openssl rand -hex 32 >"$work/other-secret"
    chmod 400 "$work/secret" "$work/other-secret"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=turn.intercord.test \
        -addext subjectAltName=DNS:turn.intercord.test -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
    (cd "$root" && mix run --no-start deploy/coturn/test/credentials.exs "$work")
    map=(--map-root-user --user)
    if (( EUID == 0 )); then map=(); chmod 755 "$work"; fi
    status=0
    unshare "${map[@]}" --net --mount --pid --fork --kill-child --mount-proc \
        bash "$here/run.sh" --inside "$work" || status=$?
    if (( status != 0 )) && [[ -f $work/turn.log ]]; then tail -n 30 "$work/turn.log" >&2; fi
    exit "$status"
fi

work=$2
fail() { echo "FAILED: $*" >&2; exit 1; }
wait_for() { for _ in {1..100}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.05; done; fail "timed out: $*"; }

mount -t tmpfs none /run
ip link set lo up
# A host that forwards packets, as Docker sets it up, is the harder case.
echo 1 >/proc/sys/net/ipv4/ip_forward

network() { # NAME HOST-ADDRESS ADDRESS
    ip netns add "$1"
    ip link add "v-$1" type veth peer name eth0 netns "$1"
    ip address add "$2/24" dev "v-$1"
    ip link set "v-$1" up
    ip -n "$1" link set lo up
    ip -n "$1" address add "$3/24" dev eth0
    ip -n "$1" link set eth0 up
    ip -n "$1" route add default via "$2"
}
network client 10.99.1.1 10.99.1.2
network other 10.99.2.1 10.99.2.2
network public 203.0.113.1 203.0.113.10

export INTERCORD_TURN_LISTEN=10.99.1.1 INTERCORD_TURN_REALM=turn.intercord.test INTERCORD_TURN_LINK=10.213.77.0
export INTERCORD_TURN_CERT=$work/cert.pem INTERCORD_TURN_KEY=$work/key.pem
export RUNTIME_DIRECTORY=$work/run CREDENTIALS_DIRECTORY=$work/creds
mkdir "$RUNTIME_DIRECTORY" "$CREDENTIALS_DIRECTORY"
cp "$work/secret" "$CREDENTIALS_DIRECTORY/secret"
as_relay=() INTERCORD_TURN_USER=root
if grep -q '4294967295$' /proc/self/uid_map; then
    # Real root: run coturn as an ordinary user, as the unit does.
    INTERCORD_TURN_USER=daemon
    chown -R daemon "$RUNTIME_DIRECTORY" "$CREDENTIALS_DIRECTORY" "$work/key.pem"
    as_relay=(setpriv --reuid daemon --regid "$(id -g daemon)" --clear-groups)
fi
export INTERCORD_TURN_USER
turn=$work/bin/intercord-turn.sh

"$turn" link-up
"$turn" link-up # Again, as after a crash.
# The reverse path filter of the SFU's namespace may drop forwarded packets too.
# Turn it off, so that the firewall alone has to stop them.
ip netns exec intercord-sfu sh -c 'for file in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 0 >"$file"; done'

# Each of these must stop before coturn starts.
refuse() {
    local reason=$1 status=0
    shift
    env "$@" timeout 5 "${as_relay[@]}" "$turn" serve >"$work/refuse.log" 2>&1 || status=$?
    [[ $status == 1 ]] && grep -q "^intercord-turn: .*$reason" "$work/refuse.log" || fail "serve accepted: $*"
}
mkdir -m 755 "$work/empty" "$work/short"
echo 1234 >"$work/short/secret"
refuse 'secret is missing' CREDENTIALS_DIRECTORY="$work/empty"
refuse 'secret must be' CREDENTIALS_DIRECTORY="$work/short"
refuse LISTEN INTERCORD_TURN_LISTEN=
refuse 'not a usable IPv4' INTERCORD_TURN_LISTEN=0.0.0.0
refuse 'not a usable IPv4' INTERCORD_TURN_LISTEN='10.99.1.1 10.213.77.1'
refuse 'not a usable IPv6' INTERCORD_TURN_LISTEN=::
refuse REALM INTERCORD_TURN_REALM='turn.test no-auth'
refuse LINK INTERCORD_TURN_LINK=203.0.113.0
refuse LINK INTERCORD_TURN_LINK=10.213.77.1
refuse CERT INTERCORD_TURN_CERT=
refuse certificate INTERCORD_TURN_KEY="$work/missing.pem"
echo 'ok: serve refuses 11 incomplete configurations'

"${as_relay[@]}" "$turn" serve >"$work/turn.log" 2>&1 &
wait_for ip netns exec client bash -c 'echo >/dev/tcp/10.99.1.1/5349'

# Nothing but the three listeners: no CLI, web admin, metrics, DTLS or wildcard.
listeners=$(ss -Hlntu | awk '{print $1, $5}' | sort -u)
[[ $listeners == $'tcp 10.99.1.1:3478\ntcp 10.99.1.1:5349\nudp 10.99.1.1:3478' ]] || fail "listeners: $listeners"
echo 'ok: coturn listens on 3478 and 5349 of the public address only'

echo_in() { local ns=$1; shift; ip netns exec "$ns" node "$here/echo.mjs" "$work/${log:-$ns}.log" "$@" & }
log=sfu echo_in intercord-sfu 10.213.77.2
echo_in other 10.99.2.2
echo_in public 203.0.113.10
echo_in client 10.99.1.2
node "$here/echo.mjs" "$work/host.log" 10.99.1.1 10.213.77.1 127.0.0.1 ::1 &
for name in sfu other public client; do wait_for grep -q ready "$work/$name.log"; done
wait_for bash -c "[[ \$(grep -c ready '$work/host.log') == 4 ]]"

ask() { # ADDRESS: exits 0 only if port 9000 there answers.
    node -e 'const s = require("dgram").createSocket(process.argv[1].includes(":") ? "udp6" : "udp4");
        s.on("message", () => process.exit(0)); s.on("error", () => process.exit(3));
        s.send("control", 9000, process.argv[1], error => { if (error) process.exit(2); });
        setTimeout(() => process.exit(1), 1000);' "$1"
}
ask 127.0.0.1 || fail 'the loopback listener is not running'
ask ::1 || fail 'the IPv6 loopback listener is not running'

if (( ${#as_relay[@]} )); then
    ask 10.213.77.2 && fail 'root reached the SFU'
    setpriv --reuid nobody --regid nogroup --clear-groups "$(command -v node)" -e '
        require("dgram").createSocket("udp4").send("control", 9000, "10.213.77.2", e => process.exit(e?.code === "EPERM" ? 0 : 1))' ||
        fail 'another local user reached the SFU'
    grep -q control "$work/sfu.log" && fail 'the SFU received a packet from another local user'
    echo 'ok: root and another local user cannot reach the SFU'
else
    echo 'skipped: other local users (needs root)'
fi

ip netns exec client node --test-reporter=spec "$here/acceptance.mjs" "$work" | tee "$work/result.txt"
# A test that silently disappeared must not pass.
grep -Eq '^ℹ pass 19$' "$work/result.txt" || fail 'expected 19 passing tests'

# What the operator can later read about a call.
# A refused peer is an address the client asked for, here once its own.
if grep -v 'A peer IP .* denied' "$work/turn.log" | grep -Eq '10\.99\.1\.2|m_member'; then fail 'the log names a client or member'; fi
if grep -q -f "$work/secret" "$work/turn.log"; then fail 'the log contains the secret'; fi
if grep -q 'Bad configuration format\|CONFIG ERROR\|deprecated' "$work/turn.log"; then fail 'coturn rejected an option'; fi
echo 'ok: the log holds no client address, member or secret'

# The firewall is what blocks the direct way, for forwarded and local packets.
nft delete table inet intercord_turn
ip netns exec client node -e 'require("dgram").createSocket("udp4").send("unguarded", 9000, "10.213.77.2", () => process.exit())'
wait_for grep -q unguarded "$work/sfu.log"
ask 10.213.77.2 || fail 'the SFU does not answer this host without the firewall'
"$turn" firewall
echo 'ok: without the firewall table the SFU is reachable, so the checks above can fail'

"$turn" link-down
[[ ! -e /run/netns/intercord-sfu ]] && ! ip link show icturn0 >/dev/null 2>&1 || fail 'link-down left something behind'
echo 'PASS'
