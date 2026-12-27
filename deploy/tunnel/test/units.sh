#!/usr/bin/env bash
# Sets up the tunnel as deploy/tunnel/README.md describes, with a stand-in for
# cloudflared that never leaves this machine. It changes the system, so it only
# runs on a disposable hosted runner. Needs nginx.
#   sudo deploy/tunnel/test/units.sh
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
root=$(readlink -f -- "$here/../../..")
work=$(mktemp -d)
tool=("$root/deploy/tunnel/intercord-tunnel.sh")
web=("$root/deploy/web/intercord-web.sh")
trap 'status=$?; if ((status)); then systemctl --no-pager -l status intercord-tunnel || true; journalctl --no-pager -n 30 -u intercord-tunnel; fi; exit $status' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
# The command must fail and say this.
refused() {
    local text=$1
    shift
    if "$@" >"$work/refused" 2>&1; then fail "not refused: $*"; fi
    grep -F -- "$text" "$work/refused" >/dev/null || fail "another reason: $(cat "$work/refused")"
}
settle() { for _ in {1..100}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }
show() { systemctl show -p "$1" --value intercord-tunnel; }
is() { [[ $(show ActiveState) == "$1" ]]; }
written() { journalctl --no-pager -o cat -u intercord-tunnel --since "$1"; }
now() { sleep 1; date '+%Y-%m-%d %H:%M:%S'; }
install -m 755 "$here/cloudflared" "$work/cloudflared"

enabled() { systemctl is-enabled intercord-tunnel 2>/dev/null || true; }
# What the tunnel was told last. "none" when nobody answers it.
last_answer() { written "$1" | grep '^answer' | tail -1; }

echo '== set up'
refused 'Set up the web server first' "${tool[@]}" install "$work/cloudflared"
useradd --system --no-create-home --shell /usr/sbin/nologin intercord-host
"${web[@]}" behind CF-Connecting-IP community=community.unregisteredzone
printf '#!/bin/sh\necho "no such flag"\n' >"$work/old"
chmod 755 "$work/old"
refused 'too old' "${tool[@]}" install "$work/old"
refused 'whole number' "${tool[@]}" install "$work/cloudflared" 3h
refused 'install first' "${tool[@]}" token
"${tool[@]}" install "$work/cloudflared"
systemd-analyze verify /etc/systemd/system/intercord-tunnel.service
token=$(openssl rand -base64 150 | tr -d '\n')
wrong() { echo "$1 $token" | "${tool[@]}" token; }
refused 'not a tunnel token' wrong 'two words'
if grep -F -- "$token" "$work/refused" >/dev/null; then fail 'a wrong token was printed'; fi
systemctl start intercord-web
if systemctl start intercord-tunnel 2>/dev/null; then fail 'it opens without a token'; fi

echo '== a failed start does not open it later'
# The operator repairs the cause while systemd still tries again.
closed_for() { for ((i = 0; i < $1; i++)); do ! is active || return 1; sleep 1; done; }
printf '%s\n' "$token" | "${tool[@]}" token | tee "$work/said"
closed_for 13 || fail 'it opened by itself after the token was saved'
is inactive || is failed || fail 'it still tries'
systemctl stop intercord-web
if systemctl start intercord-tunnel 2>/dev/null; then fail 'it opened without the web server'; fi
[[ $(systemctl is-active intercord-web) != active ]] || fail 'it started the web server'
systemctl start intercord-web
closed_for 13 || fail 'it opened by itself after the web server was started'
touch /opt/intercord-tunnel/test-refused
if systemctl start intercord-tunnel 2>/dev/null; then fail 'it opened although cloudflared ended'; fi
rm /opt/intercord-tunnel/test-refused
closed_for 13 || fail 'it opened by itself after cloudflared was repaired'

echo '== open'
[[ $(stat -c '%a %U' /etc/intercord-tunnel/token) == '400 root' ]] || fail 'the token is not private'
since=$(now)
systemctl start intercord-tunnel
is active || fail 'it does not open'
answers() { [[ $(last_answer "$since") == 'answer 503' ]]; }
settle answers || fail 'the web server does not answer it'
written "$since" | grep -x "token $(printf %s "$token" | sha256sum | cut -d' ' -f1)" >/dev/null || fail 'it got another token'
pid=$(show MainPID)
for place in "/proc/$pid/cmdline" "/proc/$pid/environ" "$work/said"; do
    if tr '\0' '\n' <"$place" | grep -F -- "$token" >/dev/null; then fail "the token is in $place"; fi
done
[[ $((16#$(cat "/proc/$pid/coredump_filter"))) == 0 && $(show MemorySwapMax) == 0 && $(show LimitCORE) == 1 ]] || fail 'a crash or swap writes the token to disk'
systemd-analyze security --no-pager --threshold=25 intercord-tunnel >/dev/null || fail 'the sandbox is weaker than it was'
[[ $(stat -c %u "/proc/$pid") != 0 ]] || fail 'it runs as root'
grep -E '^CapEff:\s+0+$' "/proc/$pid/status" >/dev/null || fail 'it has capabilities'
if journalctl --no-pager | grep -F -- "$token" >/dev/null; then fail 'the token is in the journal'; fi
if systemctl show intercord-tunnel | grep -F -- "$token" >/dev/null; then fail 'the token is in the unit'; fi
# The status shows the routes. The port is there, but nobody gets an answer.
port=$(written "$since" | sed -n 's/^status //p' | tail -1)
[[ -n $(ss -Hltn "src 127.0.0.1 and sport = :$port") ]] || fail 'there is no status to look at'
if curl -sS --max-time 3 -o /dev/null "http://127.0.0.1:$port/" 2>"$work/status"; then fail 'every user can read its status'; fi
grep -i 'timed out' "$work/status" >/dev/null || fail "another reason: $(cat "$work/status")"

echo '== an open tunnel keeps its settings'
for minutes in '' 180; do
    # shellcheck disable=SC2086 # No argument when it is empty.
    refused 'The tunnel is open' "${tool[@]}" install "$work/cloudflared" $minutes
done
[[ $(show RuntimeMaxUSec) == infinity ]] || fail 'a refused run changed the limit'

echo '== without a time limit it comes back'
kill -KILL "$pid"
back() { [[ $(show MainPID) != "$pid" ]] && is active; }
settle back || fail 'it did not come back'

echo '== it never leads around the web server'
systemctl stop intercord-web
# Nobody else gets the place, and the tunnel does not start the web server.
if runuser -u nobody -- python3 -c 'import socket; socket.create_server(("127.0.0.1", 418))' 2>/dev/null; then fail 'another user can take the address'; fi
kill -KILL "$(show MainPID)"
sleep 16
[[ $(systemctl is-active intercord-web) != active ]] || fail 'a crash started the web server'
! is active || fail 'it is open without the web server'
systemctl stop intercord-tunnel
# Another program there, even one of root, is not the web server.
python3 -m http.server --bind 127.0.0.1 418 >/dev/null 2>&1 &
other=$!
sleep 1
if systemctl start intercord-tunnel 2>/dev/null; then fail 'it opened to another program'; fi
systemctl stop intercord-tunnel
# Also while the web server runs, but on another address.
sed -i.kept 's/127.0.0.1:418 /127.0.0.1:419 /; s/127.0.0.1:418;/127.0.0.1:419;/' /etc/intercord-web/nginx.conf
systemctl start intercord-web
elsewhere() { [[ -n $(ss -Hltn 'sport = :419') ]]; }
settle elsewhere || fail 'the web server does not run elsewhere'
if systemctl start intercord-tunnel 2>/dev/null; then fail 'it opened to another program beside the web server'; fi
systemctl stop intercord-tunnel intercord-web
kill "$other"
mv /etc/intercord-web/nginx.conf.kept /etc/intercord-web/nginx.conf
systemctl start intercord-web

echo '== with a time limit it closes and stays closed'
systemctl enable --quiet intercord-tunnel
[[ $(enabled) == enabled ]] || fail 'it cannot be enabled without a limit'
"${tool[@]}" install "$work/cloudflared" 1 >"$work/said"
# A boot would open it again with new time.
[[ $(enabled) == static && ! -e /etc/systemd/system/multi-user.target.wants/intercord-tunnel.service ]] || fail "it opens at each boot: $(enabled)"
systemctl start intercord-tunnel
began=$(date +%s)
[[ $(show RuntimeMaxUSec) == 1min ]] || fail 'no limit'
refused 'The tunnel is open' "${tool[@]}" install "$work/cloudflared"
[[ $(show RuntimeMaxUSec) == 1min ]] || fail 'a refused run lifted the limit'
# Neither a crash nor a restart of the web server begins the time again.
opened=$(show MainPID)
nginx=$(systemctl show -p MainPID --value intercord-web)
kill -KILL "$nginx"
web_back() { [[ $(systemctl show -p MainPID --value intercord-web) != "$nginx" ]] && systemctl is-active intercord-web; }
sleep 6
settle web_back || fail 'the web server did not come back'
systemctl restart intercord-web
sleep 1
[[ $(show MainPID) == "$opened" ]] && is active || fail 'the web server restarted the tunnel'
closed() { ! is active; }
for _ in {1..80}; do ! closed || break; sleep 1; done
took=$(($(date +%s) - began))
((took >= 55 && took <= 75)) || fail "it closed after $took seconds"
[[ $(show Result) == timeout ]] || fail "it ended for another reason: $(show Result)"
sleep 8
closed || fail 'it opened again'
[[ $(show NRestarts) == 0 && -z $(pgrep -f 'intercord-tunnel/cloudflared') ]] || fail 'something still runs'
echo "closed after $took seconds"
# A crash does not start a new hour either.
systemctl reset-failed intercord-tunnel
systemctl start intercord-tunnel
kill -KILL "$(show MainPID)"
sleep 8
closed || fail 'a crash opened it again'
# A cloudflared that ignores the stop is killed ten seconds after its time.
touch /opt/intercord-tunnel/test-stubborn
systemctl reset-failed intercord-tunnel
sed -i 's/^RuntimeMaxSec=.*/RuntimeMaxSec=5/' /etc/systemd/system/intercord-tunnel.service.d/limit.conf
systemctl daemon-reload
systemctl start intercord-tunnel
began=$(date +%s)
gone() { [[ -z $(pgrep -f 'intercord-tunnel/cloudflared') ]]; }
for _ in {1..30}; do ! gone || break; sleep 1; done
took=$(($(date +%s) - began))
((took >= 12 && took <= 18)) || fail "a stubborn one ended after $took seconds"
rm /opt/intercord-tunnel/test-stubborn

echo '== remove'
"${tool[@]}" install "$work/cloudflared"
[[ $(show RuntimeMaxUSec) == infinity ]] || fail 'the old limit is left'
systemctl reset-failed intercord-tunnel 2>/dev/null || true
systemctl start intercord-tunnel
# Even when its unit file is gone, an open tunnel closes.
rm /etc/systemd/system/intercord-tunnel.service
"${tool[@]}" remove
gone || fail 'the tunnel is still open'
"${web[@]}" remove
[[ -z $(find /etc /opt /run /var/lib -name '*intercord-tunnel*' 2>/dev/null) ]] || fail 'something is left'
rm -rf -- "${work:?}"
echo 'All checks passed.'
