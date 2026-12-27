#!/usr/bin/env bash
# Sets up the web server as deploy/web/README.md describes and checks it. It
# changes the system, so it only runs on a disposable hosted runner. Needs nginx,
# the compiled gateway (mix compile) and the locked packages of the sign-in
# service.
#   sudo deploy/web/test/units.sh NODE MIX
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs a service.' >&2
    exit 1
fi

node=${1:?usage: units.sh NODE MIX}
mix=${2:?usage: units.sh NODE MIX}
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
root=$(readlink -f -- "$here/../../..")
if [[ ${INTERCORD_WEB_CONTAINER:-} == 1 ]]; then
    public_marker=/root/.web-public-ran
else
    public_marker=${INTERCORD_WEB_PUBLIC_MARKER:-$root/.web-public-ran}
fi
work=$(mktemp -d)
chmod 711 "$work"
ulimit -n 32768
tool=("$root/deploy/web/intercord-web.sh")
id=id.unregisteredzone
community=community.unregisteredzone
trap 'status=$?; if ((status)); then systemctl --no-pager -l status intercord-web || true; journalctl --no-pager -n 30 -u intercord-web; fi; exit $status' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
# The command must fail and say this.
refused() {
    local text=$1
    shift
    if "$@" >"$work/refused" 2>&1; then fail "not refused: $*"; fi
    grep -F -- "$text" "$work/refused" >/dev/null || fail "another reason: $(cat "$work/refused")"
}
settle() { for _ in {1..100}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }
listens() { [[ -n $(ss -Hltn "sport = :$1") ]]; }
# Every step starts with fresh limits.
step() {
    echo "== $1"
    systemctl restart intercord-web
    settle listens 418 || fail 'it does not listen'
    "$node" "$here/web.mjs" "$1" "$work"
}
certificate() {
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -days 2 -subj /CN=test \
        -addext "subjectAltName=DNS:$1" -addext basicConstraints=critical,CA:FALSE -keyout "$2" -out "$3" 2>/dev/null
}

echo '== set up'
refused 'Install the part for community' "${tool[@]}" behind X-Real-IP "community=$community"
# The two services themselves are not installed here. Only their users and the
# folders for their sockets, as systemd makes them.
for user in intercord-id intercord-host; do useradd --system --no-create-home --shell /usr/sbin/nologin $user; done
install -d -o intercord-id -g intercord-id -m 750 /run/intercord-id
install -d -o intercord-host -g intercord-host -m 750 /run/intercord-gateway
refused Usage "${tool[@]}" behind CF-Connecting-IP
refused 'is not a name' "${tool[@]}" behind CF-Connecting-IP "community=$community; include /etc/passwd"
refused 'name of a header' "${tool[@]}" behind 'X; }' "community=$community"
refused 'each part once' "${tool[@]}" behind X-Real-IP "sign-in=$id" "community=$id"
refused 'no certificate' "${tool[@]}" public "community=$community"
# Another user who takes the address would receive everything.
taken() { # nobody tries it
    if runuser -u nobody -- python3 -c 'import socket; socket.create_server(("127.0.0.1", 418))' 2>"$work/taken"; then fail 'another user can take the address'; fi
    grep 'Permission denied' "$work/taken" >/dev/null || fail "another reason: $(cat "$work/taken")"
}
start=$(</proc/sys/net/ipv4/ip_unprivileged_port_start)
sysctl -q -w net.ipv4.ip_unprivileged_port_start=0
refused 'another program could take the place' "${tool[@]}" behind X-Real-IP "community=$community"
sysctl -q -w "net.ipv4.ip_unprivileged_port_start=$start"
taken
[[ ! -e /etc/intercord-web && ! -e /etc/systemd/system/intercord-web.service ]] || fail 'a refused run left something behind'
mkdir -p /etc/intercord-id/public
certificate $id "$work/id-key.pem" /etc/intercord-id/public/cert.pem
certificate $id "$work/other-key.pem" "$work/other-cert.pem"
"${tool[@]}" behind CF-Connecting-IP "sign-in=$id" "community=$community"
systemd-analyze verify /etc/systemd/system/intercord-web.service
taken
# Files of the other parts, readable for everybody except nginx.
mkdir -p /etc/intercord-id/keys /etc/intercord-host /home/probe
touch /etc/intercord-id/keys/probe /etc/intercord-host/probe
chmod 755 /etc/intercord-id/keys
systemctl start intercord-web
settle listens 418 || fail 'it does not listen'
[[ -z $(ss -Hltn | awk '$4 ~ /:418$/ && $4 != "127.0.0.1:418"') ]] || fail 'it listens to the network'
for pid in $(pgrep -u intercord-web nginx); do
    grep -E '^CapEff:\s+0000000000000400$' "/proc/$pid/status" >/dev/null || fail 'it has more rights than ports need'
done

show() { systemctl show -p "$1" --value intercord-web; }
for setting in StartLimitIntervalUSec=0 RestartUSec=5s Restart=always MemoryMax=268435456 MemorySwapMax=0 LimitCORE=1 CoredumpFilter=0x0; do
    [[ $(show "${setting%%=*}") == "${setting#*=}" ]] || fail "not in force: $setting, but $(show "${setting%%=*}")"
done
[[ $((16#$(cat "/proc/$(show MainPID)/coredump_filter"))) == 0 ]] || fail 'a crash writes memory to disk'
systemd-analyze security --no-pager --threshold=25 intercord-web >/dev/null || fail 'the sandbox is weaker than it was'

echo '== the sandbox'
# What the running nginx sees and may do.
pid=$(show MainPID)
inside() { # COMMAND as nginx, in the view that nginx has
    nsenter --target "$pid" --mount --setuid "$(id -u intercord-web)" --setgid "$(id -g intercord-web)" -- "$@"
}
for setting in 'NoNewPrivs:.1' 'Seccomp:.2' 'CapBnd:.0000000000000400'; do
    grep -E "^$setting\$" "/proc/$pid/status" >/dev/null || fail "not in force: $setting"
done
for hidden in /etc/intercord-id/keys/probe /etc/intercord-host/probe /home/probe; do
    [[ -e $hidden && ! -e /proc/$pid/root$hidden ]] || fail "nginx sees $hidden"
done
runuser -u intercord-web -- /usr/bin/true
refused 'Permission denied' inside /usr/bin/true
# No program runs from a place that it can write to. Of several mounts on one
# place, only the last one counts.
while read -r place; do
    # Containers mount each device by itself.
    [[ ! -c /proc/$pid/root$place ]] || continue
    [[ $(stat -c '%U %A' "/proc/$pid/root$place") != @(intercord-web*|*w?) ]] || fail "programs may run from $place"
done < <(awk '{top[$5] = $6} END {for (place in top) if (top[place] ~ /^rw/ && top[place] !~ /noexec/) print place}' "/proc/$pid/mountinfo")
awk '$5 == "/" {print $6}' "/proc/$pid/mountinfo" | grep '^ro' >/dev/null || fail 'the system is not read-only'

step paths
for _ in $(seq "${WEB_LIMIT_REPEATS:-1}"); do
    step clients
    step returns
done
step places
step networks
step bytes
step useless
step lockout
step people
step community
step uploads
step strangers
step certificate
step reload
step attacks

echo '== it comes back after a crash'
pid=$(show MainPID)
kill -KILL "$pid"
back() { [[ $(show MainPID) != "$pid" ]] && listens 418; }
settle back || fail 'it did not come back'
systemctl stop intercord-web
taken
systemctl start intercord-web
settle listens 418 || fail 'it does not listen'

echo '== the real gateway'
# Its files get the group of the folder, as if the service had made them.
rm -f /run/intercord-gateway/web.sock
install -d -o "${SUDO_USER:?}" -g intercord-host -m 2750 /run/intercord-gateway
runuser -u "${SUDO_USER:?}" -- env "PATH=$(dirname -- "$node"):$PATH" "HOME=$(getent passwd "$SUDO_USER" | cut -d: -f6)" \
    MIX_ENV=dev INTERCORD_GATEWAY_SOCKET=/run/intercord-gateway/web.sock "INTERCORD_ORIGIN=https://$community" sh -c "cd '$root' && exec '$mix' run --no-compile --no-deps-check --no-halt" >"$work/gateway" 2>&1 &
gateway=$!
for _ in {1..60}; do [[ ! -S /run/intercord-gateway/web.sock ]] || break; sleep 1; done
sleep 1
[[ $(stat -c '%a %G' /run/intercord-gateway/web.sock) == '660 intercord-host' ]] || fail "the gateway did not start: $(tail -5 "$work/gateway")"
step reuse
# Without reuse, the step above would show nothing.
ss -Hx state connected | grep -F /run/intercord-gateway/web.sock >/dev/null || fail 'no connection to the gateway was kept'

echo '== nothing is written down'
marker=marker-$(openssl rand -hex 8)
send() { curl -sS -o /dev/null --max-time 10 -H 'X-Forwarded-Proto: https' "$@" 2>/dev/null || true; }
everywhere() {
    for host in $id $community other.unregisteredzone; do
        for path in /oauth/discord/callback /v1/communities/0194ad36-298f-7b7a-aee5-a860e50fef23/attachments "/$marker"; do
            send -H "Host: $host" -H "Cookie: a=$marker" -H "Authorization: Bearer $marker" -H "CF-Connecting-IP: $marker" \
                --data "$marker" "http://127.0.0.1:418$path?code=$marker&state=$marker"
        done
        send -H "Host: $host" "http://127.0.0.1:418/pair?$marker$(printf 'x%.0s' {1..70000})"
        send -H "Host: $host" -X "$marker" http://127.0.0.1:418/pair
        printf 'GET /%s\x01 HTTP/1.1\r\nHost: %s\r\n\r\n' "$marker" "$host" | timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/418; cat >&3; cat <&3' >/dev/null 2>&1 || true
    done
}
everywhere
kill "$gateway"
gone() { ! pgrep beam.smp; }
settle gone || fail 'the gateway still runs'
# Now both services are gone, which nginx would normally report.
everywhere
written() {
    { journalctl --no-pager -o cat -u intercord-web; find /var/log/nginx /var/cache/intercord-web /run/intercord-web /etc/intercord-web \
        -type f -exec cat {} + 2>/dev/null; } | grep -aF -- "$1" || true
}
[[ -z $(written "$marker") ]] || fail 'a request was written down'
# The search works, and the same nginx would have written it with a log.
sed 's#error_log /dev/null emerg;#error_log /var/cache/intercord-web/log info;#' /etc/intercord-web/nginx.conf >"$work/loud.conf"
cp /etc/intercord-web/nginx.conf "$work/quiet.conf"
cp "$work/loud.conf" /etc/intercord-web/nginx.conf
systemctl restart intercord-web
settle listens 418
everywhere
[[ -n $(written "$marker") ]] || fail 'the search finds nothing'
cp "$work/quiet.conf" /etc/intercord-web/nginx.conf

echo '== directly on the internet'
for name in $id $community; do
    install -d -m 700 /etc/letsencrypt/live
    install -d -m 755 "/etc/letsencrypt/live/$name"
    certificate "$name" "/etc/letsencrypt/live/$name/privkey.pem" "/etc/letsencrypt/live/$name/fullchain.pem"
done
occupied=$(ss -Hltnp 'sport = :443')
public=1
if [[ -n $occupied ]]; then
    owner=$(sed -n 's/.*users:(("\([^" ]*\)".*/\1/p' <<<"$occupied" | sort -u | tr '\n' ' ')
    if [[ ${INTERCORD_WEB_CONTAINER:-} == 1 ]]; then
        fail "wrong machine, run it again: port 443 is used by ${owner:-another program} in the container"
    elif [[ $owner == outbound-proxy ]]; then
        echo "port 443 belongs to this machine's outbound-proxy: the public part runs in the container step"
        public=0
    else
        fail "wrong machine, run it again: port 443 is used by ${owner:-another program}"
    fi
fi
if ((public)); then
# A program that has the port already.
python3 -m http.server --bind 127.0.0.1 443 >/dev/null 2>&1 &
other=$!
sleep 1
refused 'Another program already uses port 443. Stop it first: python3' "${tool[@]}" public "sign-in=$id" "community=$community"
kill "$other"
wait "$other" 2>/dev/null || true
"${tool[@]}" public "sign-in=$id" "community=$community"
settle listens 443 || fail 'it does not listen on 443'
# The address of the other mode is free now, but not for everybody.
taken
get() { curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --cacert "/etc/letsencrypt/live/$1/fullchain.pem" --resolve "$1:443:$2" "https://$1$3"; }
# 503, because no service runs behind it now. That is an allowed path.
[[ $(get $community 127.0.0.1 /.well-known/communities) == 503 ]] || fail 'the community is not reachable'
[[ $(get $id '[::1]' /pair) == 503 ]] || fail 'the sign-in service is not reachable over IPv6'
[[ $(get $community 127.0.0.1 /health) == 404 ]] || fail 'a path is open'
if curl -ksS --max-time 5 --resolve other.unregisteredzone:443:127.0.0.1 https://other.unregisteredzone/ >/dev/null 2>&1; then fail 'another name was answered'; fi
[[ $(curl -ksS -o /dev/null -w '%{http_code}' --max-time 5 --resolve "$id:443:127.0.0.1" -H "Host: $community" "https://$id/.well-known/communities") =~ ^(404|421|503)$ ]] || fail 'mixed names'
if runuser -u intercord-web -- cat "/etc/letsencrypt/live/$id/privkey.pem" >/dev/null 2>&1; then fail 'its user can read the key file'; fi
[[ $(stat -c '%a %U' /run/intercord-web-keys) == '750 root' ]] || fail 'another user could change the certificates'
if runuser -u nobody -- ls /run/intercord-web-keys >/dev/null 2>&1; then fail 'another user sees the keys'; fi
# A renewed certificate, as certbot puts it there.
certificate $community /etc/letsencrypt/live/$community/{privkey,fullchain}.pem
systemctl reload intercord-web
renewed() { [[ $(get $community 127.0.0.1 /.well-known/communities 2>/dev/null) == 503 ]]; }
settle renewed || fail 'a reload does not use the new certificate'
if systemctl show -p Environment intercord-web | grep -i key; then fail 'a key in the environment'; fi
# As many idle clients as fit must not use up its memory. TLS needs the most.
python3 - "$id" <<'PY' || fail 'not enough TLS connections'
import resource, socket, ssl, sys, time
from concurrent.futures import ThreadPoolExecutor
resource.setrlimit(resource.RLIMIT_NOFILE, (32768, 32768))
context = ssl._create_unverified_context()
def connect(_):
    try:
        return context.wrap_socket(socket.create_connection(("127.0.0.1", 443), 5), server_hostname=sys.argv[1])
    except OSError:
        return None
began = time.monotonic()
with ThreadPoolExecutor(32) as pool:
    clients = [client for client in pool.map(connect, range(9000)) if client]
print(f"{len(clients)} TLS connections in {time.monotonic() - began:.1f} s")
sys.exit(len(clients) < 5000)
PY
peak=$(($(show MemoryPeak) / 1048576))
echo "memory of nginx: $peak MB at most"
((peak < 230)) || fail 'idle clients nearly use up its memory'
[[ $(show NRestarts) == 0 ]] || fail 'idle clients ended the web server'
answers() { [[ $(get $community 127.0.0.1 /.well-known/communities) == 503 ]]; }
settle answers || fail 'no answer after many clients'
printf '%s\n' "${INTERCORD_WEB_CONTAINER:-machine}" >>"$public_marker"
fi

echo '== remove'
mkdir -p /etc/systemd/system/intercord-web.service.d
# Even when its unit file is gone, a running web server stops.
rm /etc/systemd/system/intercord-web.service
"${tool[@]}" remove
[[ -z $(pgrep -u intercord-web nginx) ]] || fail 'it still runs'
[[ -z $(find /etc /run /var/cache /var/lib -name '*intercord-web*' 2>/dev/null) ]] || fail 'something is left'
if getent passwd intercord-web >/dev/null; then fail 'the user is left'; fi
[[ -e /etc/letsencrypt/live/$id/privkey.pem && -e /etc/nginx/nginx.conf ]] || fail 'it removed something of others'
echo 'All checks passed.'
