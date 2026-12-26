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

useradd --system --no-create-home --shell /usr/sbin/nologin intercord-turn
install -d -m 755 /opt/intercord-turn /etc/intercord /etc/intercord/turn /etc/intercord/turn/tls
install -m 755 "$binary" "$here/../intercord-turn.sh" /opt/intercord-turn/
install -m 644 "$here/../turnserver.conf" /opt/intercord-turn/
install -m 644 "$root"/deploy/intercord-turn{,-link}.service /etc/systemd/system/
install -m 400 "$work/secret" /etc/intercord/turn/secret

certificate() {
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=turn.intercord.test \
        -addext subjectAltName=DNS:turn.intercord.test -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
    install -m 640 -g intercord-turn "$work/cert.pem" "$work/key.pem" /etc/intercord/turn/tls/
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
    "$here/../turn.env.example" >/etc/intercord/turn/turn.env

systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/intercord-turn.service /etc/systemd/system/intercord-turn-link.service
systemctl start intercord-turn
systemctl is-active --quiet intercord-turn intercord-turn-link || fail 'the units are not active'
[[ $(ps -o user:32= -p "$(main_pid)") == intercord-turn* ]] || fail 'coturn runs as the wrong user'

ip netns exec intercord-sfu node "$here/echo.mjs" "$work/sfu.log" 10.213.77.2 &
echo_pid=$!
settle grep -q ready "$work/sfu.log" || fail 'the stand-in for the SFU did not start'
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

# Both ways an operator can clear every nftables table.
kill "$echo_pid"
printf '#!/usr/sbin/nft -f\nflush ruleset\n' >/etc/nftables.conf
systemctl start nftables
for action in reload restart; do
    systemctl "$action" nftables
    settle nft list table inet intercord_turn || fail "the firewall is gone after a $action of nftables"
    settle systemctl is-active intercord-turn || fail "the relay is down after a $action of nftables"
done
echo 'ok: the firewall and relay return after nftables reloads or restarts'

systemctl stop intercord-turn-link
if systemctl is-active --quiet intercord-turn; then fail 'the relay runs without its private link'; fi
rm /etc/intercord/turn/secret
if timeout 20 systemctl start intercord-turn 2>/dev/null; then fail 'the relay started without a secret'; fi
systemctl stop intercord-turn intercord-turn-link
echo 'ok: there is no relay without the link or the secret'
echo 'PASS'
