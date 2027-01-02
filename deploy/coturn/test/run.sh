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
# Members on IPv6, and enough addresses to stand for many members.
ip address add 2001:db8:1::1/64 dev v-client nodad
for host in 2 3 4; do ip -n client address add "2001:db8:1::$host/64" dev eth0 nodad; done
for network in {0..5}; do ip -n client address add "2001:db8:2:$network::1/128" dev lo nodad; done
ip route add 2001:db8:2::/56 via 2001:db8:1::2
for host in {100..199} {210..213}; do ip -n client address add "10.99.1.$host/24" dev eth0; done

export INTERCORD_TURN_LISTEN='10.99.1.1 2001:db8:1::1' INTERCORD_TURN_REALM=turn.intercord.test INTERCORD_TURN_LINK=10.213.77.0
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

# Everything the script could leave behind on the host.
leftovers() {
    ip -o link show icturn0 2>/dev/null || true
    ls /run/netns | grep intercord || true
    nft list tables | grep intercord || true
    ip rule | grep -E '^77' || true
    ip route show table all | grep -F 10.213.77 || true
}
clean() { local left; left=$(leftovers); [[ -z $left ]] || fail "$1 left behind: $left"; }

"$turn" link-up
"$turn" link-up # Again, as after a crash.
"$turn" guard
for link in '' nonsense 10.213.77.1; do
    INTERCORD_TURN_LINK=$link "$turn" link-down || fail "link-down failed with INTERCORD_TURN_LINK=$link"
    clean 'link-down'
    if INTERCORD_TURN_LINK=$link "$turn" link-up 2>/dev/null; then fail "link-up accepted $link"; fi
    clean 'a refused link-up'
    "$turn" link-up
done
env -u INTERCORD_TURN_LINK "$turn" link-down
clean 'link-down without settings'
echo 'ok: link-down removes everything, whatever the settings say'

# Let each command of link-up that adds something fail once.
mkdir "$work/shim"
cat >"$work/shim/ip" <<SHIM
#!/bin/bash
[[ " \$* " == *' add '* || " \$* " == *' set '* || " \$* " == *' replace '* ]] || exec $(command -v ip) "\$@"
echo >>"$work/steps"
(( \$(wc -l <"$work/steps") != FAIL_AT )) || exit 1
exec $(command -v ip) "\$@"
SHIM
chmod +x "$work/shim/ip"
steps=0
while :; do
    : >"$work/steps"
    if FAIL_AT=$(( steps + 1 )) PATH=$work/shim:$PATH "$turn" link-up 2>/dev/null; then break; fi
    steps=$(( steps + 1 ))
    clean "link-up that failed at step $steps"
done
(( steps == 14 )) || fail "expected 14 steps in link-up, saw $steps"
"$turn" link-down
if INTERCORD_TURN_USER=nosuchuser "$turn" link-up 2>/dev/null; then fail 'link-up accepted an unknown user'; fi
clean 'link-up for an unknown user'
echo 'ok: link-up leaves nothing behind when any of its 14 steps fails'

ip link add lan type dummy
ip link set lan up
for address in 10.213.77.1/24 10.213.77.2/32 10.213.0.1/16; do
    ip address add "$address" dev lan
    if "$turn" link-up 2>"$work/used.log"; then fail "link-up took a network in use: $address"; fi
    grep -q 'already in use' "$work/used.log" || fail "wrong reason for $address: $(cat "$work/used.log")"
    ip address delete "$address" dev lan
done
ip link delete lan
echo 'ok: link-up refuses a network that the host already uses'

# The strictest reverse path check on the host must not stop the SFU's answers.
for file in /proc/sys/net/ipv4/conf/{all,default}/rp_filter; do echo 1 >"$file"; done
"$turn" link-up
# In the SFU's namespace the same check may drop forwarded packets too. Turn it
# off, so that the guards on the host alone have to stop them.
ip netns exec intercord-sfu sh -c 'for file in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 0 >"$file"; done'

# Each of these must stop before coturn starts.
refused=0
refuse() {
    local reason=$1 status=0
    refused=$(( refused + 1 ))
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
for address in :: ::0 0:: 0:0:0:0:0:0:0:0 0000::0000 ::0.0.0.0 ::ffff:0:0 ::ffff:0.0.0.0 0:0:0:0:0:ffff:0:0 ::1 fe80::1 ff02::1; do
    refuse 'not a usable IPv6' INTERCORD_TURN_LISTEN="$address"
    refuse 'not a usable IPv6' INTERCORD_TURN_LISTEN="10.99.1.1 $address"
done
refuse 'not a usable IPv4' INTERCORD_TURN_LISTEN='10.99.1.1 10.213.77.2'
# Coturn would skip these and then listen everywhere.
for address in 2001:::1 2001:db8:1 2001:db8::1::2 fd00:1:2:3:4:5:6:7:8 2001:db8:1::99 10.99.1.7; do
    refuse 'not an address of this host' INTERCORD_TURN_LISTEN="$address"
done
refuse REALM INTERCORD_TURN_REALM='turn.test no-auth'
refuse LINK INTERCORD_TURN_LINK=203.0.113.0
refuse LINK INTERCORD_TURN_LINK=10.213.77.1
refuse CERT INTERCORD_TURN_CERT=
refuse certificate INTERCORD_TURN_KEY="$work/missing.pem"
echo "ok: serve refuses $refused bad configurations"

# As many files as the unit allows.
(ulimit -n "$(sed -n 's/^LimitNOFILE=//p' "$root/deploy/intercord-turn.service")"; exec "${as_relay[@]}" "$turn" serve) >"$work/turn.log" 2>&1 &
wait_for ip netns exec client bash -c 'echo >/dev/tcp/10.99.1.1/5349'

# Fixed relay threads: a host with many CPUs must stay below the unit's TasksMax.
threads=$(ls "/proc/$(pgrep -f "$work/bin/turnserver")/task" | wc -l)
(( threads <= 8 )) || fail "coturn runs $threads threads"

# Nothing but the listeners: no CLI, web admin, metrics, DTLS or wildcard.
listeners=$(ss -Hlntu | awk '{print $1, $5}' | sort -u)
expected=$(for address in 10.99.1.1 '[2001:db8:1::1]'; do printf '%s\n' "tcp $address:3478" "tcp $address:5349" "udp $address:3478"; done | sort)
[[ $listeners == "$expected" ]] || fail "listeners: $listeners"
echo 'ok: coturn listens on 3478 and 5349 of the public addresses only'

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

# Sends one packet to the SFU as somebody. The answer is what the SFU recorded.
knock() { # TEXT COMMAND...
    local text=$1
    shift
    "$@" "$(command -v node)" -e 'require("dgram").createSocket("udp4").send(process.argv[1], 9000, "10.213.77.2", () => process.exit())' "$text"
}
got() { sleep 0.3; grep -q "\"$1\"" "$work/sfu.log"; }
as_client=(ip netns exec client)
as_nobody=(setpriv --reuid nobody --regid nogroup --clear-groups)

if (( ${#as_relay[@]} )); then
    knock from-root env
    knock from-nobody "${as_nobody[@]}"
    if got from-root || got from-nobody; then fail 'another local user reached the SFU'; fi
    echo 'ok: root and another local user cannot reach the SFU'
else
    echo 'skipped: other local users (needs root)'
fi

ip netns exec client node --test-reporter=spec "$here/acceptance.mjs" "$work" | tee "$work/result.txt"
# A test that silently disappeared must not pass.
grep -Eq '^ℹ pass 30$' "$work/result.txt" || fail 'expected 30 passing tests'

# The unit's own filters decide what reaches the journal. Here grep applies them.
sed -n 's/^LogFilterPatterns=~//p' "$root/deploy/intercord-turn.service" >"$work/filters"
[[ $(wc -l <"$work/filters") == 4 ]] || fail 'expected four log filters in the unit'
for kind in TCP TLS/TCP; do
    grep -q "socket error: .* 10\.99\.1\.2:[0-9]* ($kind socket" "$work/turn.log" || fail "no log line of a broken $kind client to filter"
done
grep -q 'socket event: .* remote 10\.99\.1\.2:' "$work/turn.log" || fail 'no log line of a client that sent nonsense to filter'
grep -vEf "$work/filters" "$work/turn.log" >"$work/journal.log" || true
# What coturn reports about itself has to stay. units.sh causes the first one.
for line in 'create_server_socket: socket error: Address family not supported by protocol' \
    'Cannot bind TLS/TCP listener socket to addr 10.99.1.1:5349' 'udp send: Network is unreachable'; do
    grep -vqEf "$work/filters" <<<"ERROR $line" || fail "the unit hides: $line"
done
# What the operator can later read about a call.
# A refused peer is an address the client asked for, here once its own.
if grep -v 'A peer IP .* denied' "$work/journal.log" | grep -Eq '10\.99\.1\.[12][0-9]*|2001:db8:1::[2-4]|2001:db8:2:|m_member'; then fail 'the log names a client or member'; fi
if grep -q -f "$work/secret" "$work/turn.log"; then fail 'the log contains the secret'; fi
if grep -q 'Bad configuration format\|CONFIG ERROR\|deprecated' "$work/turn.log"; then fail 'coturn rejected an option'; fi
echo 'ok: the log holds no client address, member or secret'

# What only one firewall rule stops. Each has to arrive once the table is gone.
sends_udp='const s = require("dgram").createSocket("udp4"); const [text, to, from] = process.argv.slice(1);
    s.on("error", () => process.exit()); s.bind(0, from, () => s.send(text, 9000, to, () => process.exit()));'
sends_tcp='const s = require("net").connect(9000, process.argv[2]); setTimeout(() => process.exit(), 500);
    s.on("error", () => process.exit()); s.on("connect", () => s.end(process.argv[1]));'
one_rule() { # PREFIX
    "${as_relay[@]}" "$(command -v node)" -e "$sends_tcp" "$1-tcp" 10.213.77.2
    "${as_relay[@]}" "$(command -v node)" -e "$sends_udp" "$1-source" 10.213.77.2 10.99.1.1
    ip netns exec intercord-sfu node -e "$sends_udp" "$1-port" 10.213.77.1 10.213.77.2
    sleep 0.3
}
# TCP segments that reached the SFU. Its answers are dropped as well, so a
# connection that fails does not show which rule stopped it.
segments() { ip netns exec intercord-sfu awk '/^Tcp: [0-9]/ { print $11 }' /proc/net/snmp; }
arrived() { grep -q "\"$1\"" "$work/$2.log"; }
before=$(segments)
one_rule guarded
if arrived guarded-tcp sfu || [[ $(segments) != "$before" ]]; then fail "the relay's user reached the SFU over TCP"; fi
if arrived guarded-source sfu; then fail 'the SFU received a packet from another address of this host'; fi
if arrived guarded-port host; then fail 'the SFU reached a port of this host outside the relay range'; fi

# Each guard has to hold without the other, and the relay without the table.
nft flush ruleset
knock client-routing "${as_client[@]}"
if got client-routing; then fail 'a client reached the SFU without the firewall table'; fi
if (( ${#as_relay[@]} )); then
    knock nobody-routing "${as_nobody[@]}"
    if got nobody-routing; then fail 'another local user reached the SFU without the firewall table'; fi
fi
knock relay-user "${as_relay[@]}"
got relay-user || fail "the relay's user lost the SFU with the firewall table"
one_rule open
arrived open-tcp sfu && arrived open-source sfu && arrived open-port host || fail 'the three checks of single firewall rules cannot fail'
echo 'ok: the table limits the SFU link to UDP, the relay address and the relay ports'
echo 'ok: without the firewall table there is still no route to the SFU'

# Another program removed the routing rules, and another machine on the way out
# has the SFU's address. Calls stop, but no sound may go there.
"$turn" guard
ip -n public address add 10.213.77.2/32 dev eth0
log=elsewhere echo_in public 10.213.77.2
wait_for grep -q ready "$work/elsewhere.log"
ip route add default via 203.0.113.10
for pref in 7701 7702 7703 7704; do ip rule delete pref "$pref"; done
knock lost-guarded "${as_relay[@]}"
sleep 0.3
if arrived lost-guarded elsewhere; then fail 'packets for the SFU left this host'; fi
nft flush ruleset
knock lost-unguarded "${as_relay[@]}"
sleep 0.3
arrived lost-unguarded elsewhere || fail 'the check of the way out cannot fail'
ip route delete default via 203.0.113.10
echo 'ok: without the routing rules nothing for the SFU leaves this host'

"$turn" guard
# Both rules that stop packets. A strict reverse path check applies the second
# one to a client's packet as well.
ip rule delete pref 7703
ip rule delete pref 7704
ip route add 10.213.77.2 dev icturn0 src 10.213.77.1
# The way out for an SFU that found another route.
ip -n intercord-sfu route add default via 10.213.77.1
from_sfu() { # TEXT, sent to a client and to the host's public address
    for address in 10.99.1.2 10.99.1.1; do
        ip netns exec intercord-sfu node -e "$sends_udp" "$1" "$address" 10.213.77.2
    done
    sleep 0.3
}
from_sfu sfu-guarded
if arrived sfu-guarded client; then fail 'the firewall forwarded a packet of the SFU'; fi
if arrived sfu-guarded host; then fail 'the SFU reached the public address of this host'; fi
knock client-table "${as_client[@]}"
if got client-table; then fail 'a client reached the SFU without the routing rules'; fi
if (( ${#as_relay[@]} )); then
    knock nobody-table "${as_nobody[@]}"
    if got nobody-table; then fail 'another local user reached the SFU without the routing rules'; fi
fi
echo 'ok: without the routing rules the firewall table still stops everyone else'

nft flush ruleset
knock unguarded "${as_client[@]}"
got unguarded || fail 'the checks above cannot fail: nobody reaches the SFU without the guards either'
from_sfu sfu-unguarded
arrived sfu-unguarded client && arrived sfu-unguarded host || fail 'the SFU reaches nobody without the guards either'
echo 'ok: without both guards the SFU is reachable, so these checks can fail'

"$turn" link-down
clean link-down
echo 'PASS'
