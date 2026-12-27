#!/usr/bin/env bash
# Installs the TURN units as docs/voice-turn.md describes and checks that they
# work under their sandbox. It changes the system, so it only runs on a
# disposable hosted runner.
#   sudo deploy/coturn/test/units.sh TURNSERVER CREDENTIALS-DIRECTORY
# The directory holds the files that credentials.exs reads and wrote.
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
root=$(readlink -f -- "$here/../../..")
binary=${1:?usage: units.sh TURNSERVER CREDENTIALS-DIRECTORY}
work=$(readlink -e -- "${2:?usage: units.sh TURNSERVER CREDENTIALS-DIRECTORY}")
trap 'status=$?; if (( status )); then journalctl --no-pager -n 60 -u intercord-turn -u intercord-turn-link; fi; exit $status' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
# Services settle in well under five seconds.
settle() { for _ in {1..50}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }

# deploy/README.md leaves this directory closed to every other user, and the
# relay must work beside it.
umask 022
useradd --system --no-create-home --shell /usr/sbin/nologin intercord
install -d -m 700 /etc/intercord

useradd --system --no-create-home --shell /usr/sbin/nologin intercord-turn
install -d -m 755 /opt/intercord-turn /etc/intercord-turn /etc/intercord-turn/tls
install -m 755 "$binary" "$here/../intercord-turn.sh" /opt/intercord-turn/
install -m 644 "$here/../turnserver.conf" /opt/intercord-turn/
install -m 644 "$root"/deploy/intercord-turn{,-link}.service /etc/systemd/system/
install -D -m 644 "$root/deploy/intercord-turn-guard.conf" /etc/systemd/system/nftables.service.d/intercord-turn.conf
install -D -m 644 "$root/deploy/intercord-turn-networkd.conf" /etc/systemd/networkd.conf.d/intercord-turn.conf
systemctl restart systemd-networkd
install -m 400 "$work/secret" /etc/intercord-turn/secret
install -o intercord -m 400 /etc/intercord-turn/secret /etc/intercord-turn/gateway-secret
runuser -u intercord -- cat /etc/intercord-turn/gateway-secret | cmp - "$work/secret" || fail 'the gateway cannot read its secret'

certificate() {
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=turn.intercord.test \
        -addext subjectAltName=DNS:turn.intercord.test -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
    install -m 640 -g intercord-turn "$work/cert.pem" "$work/key.pem" /etc/intercord-turn/tls/
}
serves_certificate() {
    [[ $(openssl s_client -connect 10.99.1.1:5349 -servername turn.intercord.test </dev/null 2>/dev/null |
        openssl x509 -noout -fingerprint -sha256) == "$(openssl x509 -in "$work/cert.pem" -noout -fingerprint -sha256)" ]]
}
main_pid() { systemctl show -p MainPID --value intercord-turn; }

# A stand-in for the public address of the host.
ip link add icpublic type dummy
ip address add 10.99.1.1/24 dev icpublic
ip link set icpublic up
certificate
sed -e 's/^INTERCORD_TURN_LISTEN=.*/INTERCORD_TURN_LISTEN=10.99.1.1/' \
    -e 's/^INTERCORD_TURN_REALM=.*/INTERCORD_TURN_REALM=turn.intercord.test/' \
    "$here/../turn.env.example" >"$work/turn.env"
install -m 644 "$work/turn.env" /etc/intercord-turn/turn.env

systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/intercord-turn.service /etc/systemd/system/intercord-turn-link.service
for unit in intercord-turn intercord-turn-link; do
    allowed=" $(systemctl show -p SystemCallFilter --value "$unit") "
    [[ $allowed == *' socket '* ]] || fail "cannot read the system calls of $unit"
    [[ $allowed != *io_uring* ]] || fail "$unit may use io_uring"
done
systemctl start intercord-turn
systemctl is-active --quiet intercord-turn intercord-turn-link || fail 'the units are not active'
[[ $(ps -o user:32= -p "$(main_pid)") == intercord-turn* ]] || fail 'coturn runs as the wrong user'

stand_in() {
    rm -f "$work/sfu.log"
    ip netns exec intercord-sfu node "$here/echo.mjs" "$work/sfu.log" 10.213.77.2 &
    echo_pid=$!
    settle grep -q ready "$work/sfu.log" || fail 'the stand-in for the SFU did not start'
}
stand_in
cat >"$work/smoke.mjs" <<JS
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TurnClient } from "$here/turn-client.mjs";
const { valid, wrong_secret, expired } = JSON.parse(readFileSync("$work/credentials.json"));
const ca = readFileSync("$work/cert.pem");
const open = url => TurnClient.open({ host: "10.99.1.1", port: 3478, transport: "udp", ...url }, ca);
for (const url of [{}, { port: 5349, transport: "tls", name: "turn.intercord.test" }]) {
    const turn = await open(url);
    assert.equal((await turn.allocate(valid)).code, 0);
    for (const address of ["127.0.0.1", "10.99.1.1", "1.1.1.1"]) assert.equal(await turn.permit(address), 403);
    assert.equal(await turn.permit("10.213.77.2"), 0);
    turn.send("10.213.77.2", 9000, "unit");
    assert.equal(await turn.receive(), "echo unit");
    // Otherwise it counts against the quota for ten more minutes.
    assert.equal(await turn.refresh(0), 0);
    turn.close();
}
for (const credential of [wrong_secret, expired]) {
    const turn = await open({});
    assert.equal((await turn.allocate(credential)).code, 401);
    turn.close();
}
JS
node "$work/smoke.mjs"
echo 'ok: the installed service relays to the SFU and refuses the rest'

serves_certificate || fail 'the service does not serve its certificate'
pid=$(main_pid)
certificate
systemctl reload intercord-turn
settle serves_certificate || fail 'a reload does not serve the renewed certificate'
[[ $(main_pid) == "$pid" ]] || fail 'a reload restarted coturn'
echo 'ok: a reload serves the renewed certificate without a restart'

# A broken connection. Coturn logs the client's address, and the unit drops it.
cat >"$work/reset.mjs" <<JS
import { readFileSync } from "node:fs";
import { TurnClient } from "$here/turn-client.mjs";
const { valid } = JSON.parse(readFileSync("$work/credentials.json"));
for (const url of [{ port: 3478, transport: "tcp" }, { port: 5349, transport: "tls", name: "turn.intercord.test" }]) {
    const turn = await TurnClient.open({ host: "10.99.1.1", ...url }, readFileSync("$work/cert.pem"));
    await turn.allocate(valid);
    turn.reset();
    const confused = await TurnClient.open({ host: "10.99.1.1", ...url }, readFileSync("$work/cert.pem"));
    await confused.allocate(valid);
    confused.sendNonsense();
}
setTimeout(() => process.exit(), 300);
JS
broken_clients() { # SINCE [TEXT]
    journalctl --sync
    journalctl -u intercord-turn --since "@$1" -o cat | grep -cE "${2:-socket (error|event):}" || true
}
since=$(date +%s)
node "$work/reset.mjs"
sleep 1
[[ $(broken_clients "$since") == 0 ]] || fail 'the journal names a client whose connection broke'
mkdir -p /run/systemd/system/intercord-turn.service.d
printf '[Service]\nLogFilterPatterns=\n' >/run/systemd/system/intercord-turn.service.d/test.conf
systemctl daemon-reload
systemctl restart intercord-turn
since=$(date +%s)
node "$work/reset.mjs"
sleep 1
[[ $(broken_clients "$since") != 0 ]] || fail 'without the filters there is nothing to drop, so the check cannot fail'
rm /run/systemd/system/intercord-turn.service.d/test.conf
systemctl daemon-reload
systemctl restart intercord-turn
echo 'ok: the journal does not name a client whose connection broke'

# Take dumps as apport and systemd-coredump do: through a pipe, which ignores
# LimitCORE. Without the filter the same search finds the secret.
printf '#!/bin/sh\ncat >%s/core\nmv %s/core %s/core-%s\n' "$work" "$work" "$work" done >"$work/save-core"
chmod 755 "$work/save-core"
pattern=$(cat /proc/sys/kernel/core_pattern)
echo "|$work/save-core" >/proc/sys/kernel/core_pattern
secret_in_dump() {
    rm -f "$work/core-done"
    kill -ABRT "$(main_pid)"
    settle test -s "$work/core-done" || fail 'there was no dump to search'
    grep -caF "$(cat "$work/secret")" "$work/core-done" || true
}
[[ $(secret_in_dump) == 0 ]] || fail 'a crash writes the shared secret to disk'
printf '[Service]\nCoredumpFilter=default\n' >/run/systemd/system/intercord-turn.service.d/test.conf
systemctl daemon-reload
systemctl restart intercord-turn
[[ $(secret_in_dump) != 0 ]] || fail 'the search does not find the secret without the filter either'
echo "$pattern" >/proc/sys/kernel/core_pattern
rm "$work/core-done" /run/systemd/system/intercord-turn.service.d/test.conf
systemctl daemon-reload
# These quick restarts would count against the limit for the next steps.
systemctl reset-failed intercord-turn
systemctl restart intercord-turn
echo 'ok: a crash does not write the shared secret to disk'

# Coturn starts without a listener it cannot open. The journal has to say so.
ip address add 2001:db8:1::1/64 dev icpublic nodad
sed -i 's/^INTERCORD_TURN_LISTEN=.*/INTERCORD_TURN_LISTEN="10.99.1.1 2001:db8:1::1"/' /etc/intercord-turn/turn.env
printf '[Service]\nRestrictAddressFamilies=\nRestrictAddressFamilies=AF_UNIX AF_INET AF_NETLINK\n' >/run/systemd/system/intercord-turn.service.d/test.conf
systemctl daemon-reload
since=$(date +%s)
systemctl restart intercord-turn
sleep 1
[[ $(broken_clients "$since" 'create_server_socket: socket error') != 0 ]] || fail 'the journal hides a listener that did not open'
rm /run/systemd/system/intercord-turn.service.d/test.conf
install -m 644 "$work/turn.env" /etc/intercord-turn/turn.env
systemctl daemon-reload
systemctl restart intercord-turn
echo 'ok: the journal shows a listener that did not open'

# Every way an operator can clear the nftables tables. Calls must go on, and
# nobody else may reach the SFU, not even in between.
table_exists() { nft list table inet intercord_turn; }
outsider() {
    runuser -u nobody -- "$(command -v node)" -e '
        require("dgram").createSocket("udp4").send("outsider", 9000, "10.213.77.2", () => process.exit())'
    sleep 0.2
    if grep -q outsider "$work/sfu.log"; then fail "another local user reached the SFU after: $1"; fi
}
pid=$(main_pid)
printf '#!/usr/sbin/nft -f\nflush ruleset\n' >/etc/nftables.conf
for action in start reload restart 'reload-or-restart' stop start; do
    systemctl "$action" nftables
    outsider "$action nftables"
    if [[ $action == stop ]]; then
        if table_exists >/dev/null 2>&1; then fail 'stopping nftables should have cleared the table'; fi
    else
        settle table_exists || fail "the firewall table is gone after: $action nftables"
    fi
    node "$work/smoke.mjs" || fail "the relay does not work after: $action nftables"
done
nft -f /etc/nftables.conf
if table_exists >/dev/null 2>&1; then fail 'nft -f should have cleared the table'; fi
outsider 'nft -f /etc/nftables.conf'
node "$work/smoke.mjs"
systemctl reload intercord-turn-link
table_exists >/dev/null || fail 'a reload of the link does not restore the table'
[[ $(main_pid) == "$pid" ]] || fail 'an nftables change restarted the relay'
echo 'ok: starting, reloading, stopping or flushing nftables neither opens the SFU nor ends calls'

# Without its setting, systemd-networkd removes routing rules on each of these.
rules_kept() {
    sleep 2
    [[ $(ip rule | grep -c '^77') == 4 ]] || fail "the routing rules are gone after: $1"
    outsider "$1"
    node "$work/smoke.mjs" || fail "the relay does not work after: $1"
}
printf '[Match]\nName=iclan*\n[Network]\nAddress=192.0.2.9/24\n' >/etc/systemd/network/10-iclan.network
networkctl reload
ip link add iclan0 type dummy
rules_kept 'a new interface'
printf '[Match]\nName=iclan*\n[Network]\nAddress=192.0.2.10/24\n' >/etc/systemd/network/10-iclan.network
networkctl reload
rules_kept 'networkctl reload'
networkctl reconfigure iclan0
rules_kept 'networkctl reconfigure'
systemctl restart systemd-networkd
rules_kept 'a restart of systemd-networkd'
[[ $(main_pid) == "$pid" ]] || fail 'systemd-networkd restarted the relay'
echo 'ok: the routing rules survive systemd-networkd'

kill "$echo_pid"
ip address flush dev icturn0
systemctl restart intercord-turn-link
settle systemctl is-active intercord-turn || fail 'the relay did not come back with the link'
stand_in
node "$work/smoke.mjs"
echo 'ok: a restart of the link repairs a removed address'

# A broken settings file must not keep the link alive.
echo 'INTERCORD_TURN_LINK=' >/etc/intercord-turn/turn.env
kill "$echo_pid"
systemctl stop intercord-turn-link
[[ ! -e /run/netns/intercord-sfu && ! -e /sys/class/net/icturn0 ]] || fail 'the link outlived its unit'
if systemctl is-active --quiet intercord-turn; then fail 'the relay runs without its private link'; fi
if systemctl start intercord-turn-link 2>/dev/null; then fail 'the link started without its settings'; fi
cp "$work/turn.env" /etc/intercord-turn/turn.env
systemctl reset-failed intercord-turn-link
rm /etc/intercord-turn/secret
if timeout 20 systemctl start intercord-turn 2>/dev/null; then fail 'the relay started without a secret'; fi
systemctl stop intercord-turn intercord-turn-link
echo 'ok: there is no relay without the link or the secret'
echo 'PASS'
