#!/usr/bin/env bash
# Sets up a community host as deploy/host/README.md describes and checks it. It
# changes the system, so it only runs on a disposable hosted runner.
#   sudo deploy/host/test/units.sh BUILD MONGOD NODE
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

build=${1:?usage: units.sh BUILD MONGOD NODE}
mongod=${2:?usage: units.sh BUILD MONGOD NODE}
node=${3:?usage: units.sh BUILD MONGOD NODE}
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
root=$(readlink -f -- "$here/../../..")
work=$(mktemp -d)
tool=("$root/deploy/host/intercord-host.sh")
etc=/etc/intercord-host
socket=/run/intercord-gateway/web.sock
origin=https://community.unregisteredzone
report() {
    systemctl --no-pager -l status intercord-db intercord-host intercord-backup.timer
    journalctl --no-pager -n 30 -u intercord-backup | cut -c1-400
    journalctl --no-pager -n 30 -u intercord-host | cut -c1-400
    # MongoDB writes a lot. Only warnings and errors.
    journalctl --no-pager -o cat -n 400 -u intercord-db | grep -vE '"s":"[ID]' | tail -20 | cut -c1-400
}
# The report is long, so the reason comes once more after it.
failed=
set -E
trap 'failed="line $LINENO: $BASH_COMMAND"' ERR
trap 'status=$?; if ((status)); then report || true; echo "FAILED: $failed" >&2; fi; exit $status' EXIT
fail() { failed=$*; echo "FAILED: $*" >&2; exit 1; }
# The command must fail and say this.
refused() {
    local text=$1
    shift
    if "$@" >"$work/refused" 2>&1; then fail "not refused: $*"; fi
    grep -qF -- "$text" "$work/refused" || fail "another reason: $(cat "$work/refused")"
}
show() { systemctl show -p "$2" --value "$1"; }
settle() { for _ in {1..600}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }
healthy() { [[ $(curl -fsS --max-time 5 --unix-socket $socket http://localhost/health) == *'"storage":"mongo"'* ]]; }
discovery() {
    curl -fsS --max-time 5 --unix-socket "$socket" -H "Host: ${origin#https://}" \
        -H 'X-Forwarded-Proto: https' http://localhost/.well-known/communities
}
assert_default() {
    local id
    id=$(sed -n 's/^INTERCORD_COMMUNITY_ID=//p' "$etc/host.env")
    discovery | "$node" -e '
        const { deepStrictEqual } = require("node:assert/strict");
        const { readFileSync } = require("node:fs");
        const [origin, id, slug, ...old] = process.argv.slice(1);
        deepStrictEqual(JSON.parse(readFileSync(0, "utf8")), {
            version: 1, origin, default: slug,
            communities: Object.fromEntries([slug, ...old].map(name => [name, id]))
        });
    ' "$origin" "$id" "$@"
}
person() { "$node" "$here/people.mjs" "$work/id-key" $etc/host.env "$work/person" "$@"; }
secrets() { (cd $etc && sha256sum db-keyfile db-password member-key mongo-uri host.env); }
current() { readlink -f /opt/intercord-host/current; }
# Both services run the programs of the current version.
runs_current() {
    [[ $(readlink "/proc/$(show intercord-db MainPID)/exe") == "$(current)/mongod" ]] || return 1
    # The start script of the gateway replaces itself with the Erlang machine.
    [[ $(readlink "/proc/$(show intercord-host MainPID)/exe") == "$(current)/gateway/"*beam.smp ]]
}
media=/run/intercord-media.sock
# The gateway's own code asks for a thumbnail, in place of the gateway in its
# unit: with its user, groups, sandbox and settings.
thumbnail() { # RESULT
    local run
    cat >/opt/intercord-host/ask.exs <<'ELIXIR'
alias Intercord.Gateway.{MemberConfig, Thumbnails}
{:ok, _} = Thumbnails.start_link(address: {:local, MemberConfig.load!().media_socket}, port: 0)
chunk = fn type, data -> <<byte_size(data)::32, type::binary, data::binary, :erlang.crc32([type, data])::32>> end
pixels = :zlib.compress(:binary.copy(<<0, :binary.copy(<<200, 80, 40>>, 1000)::binary>>, 500))
png = <<0x89, "PNG\r\n", 0x1A, "\n">> <> chunk.("IHDR", <<1000::32, 500::32, 8, 2, 0, 0, 0>>) <>
  chunk.("IDAT", pixels) <> chunk.("IEND", "")
case Thumbnails.make(png, "somebody") do
  {:ok, made} -> IO.puts("thumbnail #{made.type} #{made.width}x#{made.height}")
  {:error, reason} -> IO.puts("thumbnail #{inspect(reason)}")
end
ELIXIR
    systemctl stop intercord-host
    mkdir -p /etc/systemd/system/intercord-host.service.d
    printf '[Service]\nExecStart=\nExecStart=%s eval "Code.eval_file(~s(/opt/intercord-host/ask.exs))"\nRestart=no\n' \
        /opt/intercord-host/current/gateway/bin/intercord_host >/etc/systemd/system/intercord-host.service.d/ask.conf
    systemctl daemon-reload
    systemctl start intercord-host
    run=$(show intercord-host InvocationID)
    said() { journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$run" | sed -n 's/^thumbnail //p' | grep .; }
    settle said || fail 'nobody asked for a thumbnail'
    [[ $(said) == "$1" ]] || fail "the thumbnail service: $(said)"
    rm -r /etc/systemd/system/intercord-host.service.d /opt/intercord-host/ask.exs
    systemctl daemon-reload
    systemctl reset-failed intercord-host 2>/dev/null || true
    systemctl restart intercord-host
    settle healthy || fail 'no answer after a thumbnail'
}
# What an update must leave as it is, apart from the programs.
installed() {
    secrets
    getent passwd intercord-host
    getent group intercord intercord-host
    sha256sum /etc/systemd/system/intercord-*
    stat -c '%a %U %G %N' /usr/local/lib/intercord{,/*} /var/lib/intercord-media /var/lib/intercord-host $media
}
# An unprivileged container may not filter addresses, and shares some settings
# of the kernel with its host.
container=$(systemd-detect-virt --container || true)

echo '== install and set up'
openssl genpkey -algorithm ed25519 -out "$work/id-key"
openssl pkey -in "$work/id-key" -pubout -outform DER | tail -c 32 >"$work/id-public"
refused 'install first' "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public"
chmod 755 "$work"
cp -r "$root/deploy" "$work/deploy"
refused 'as root' runuser -u nobody -- "$work/deploy/host/intercord-host.sh" remove
refused 'MongoDB 8.0 is needed' "${tool[@]}" install "$build" /bin/true
# Under another file name, as people may save it.
cp "$mongod" "$work/mongod-8"
"${tool[@]}" install "$build" "$work/mongod-8"
systemd-analyze verify /etc/systemd/system/intercord-{db,host}.service /etc/systemd/system/intercord-media.socket
refused 'setup first' "${tool[@]}" mongo --check
refused 'different addresses' "${tool[@]}" setup $origin $origin "$work/id-public"
refused 'community slug' "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public" BadSlug
refused 'community slug' "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public" ""
for old in 'retro,' ',retro' 'retro,,previous' $'retro\nprevious'; do
    refused 'old community slugs' "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public" community "$old"
done
[[ ! -e $etc ]] || fail 'a refused setup left something behind'
# A setup that stops before its end. The database runs then, without any user.
mkdir "$work/bin"
printf '#!/bin/sh\nexit 1\n' >"$work/bin/mongosh"
# Nobody may read a secret, not even while it is written.
cat >"$work/bin/openssl" <<SHIM
#!/bin/bash
folder=\$(dirname "\$(readlink /proc/\$\$/fd/1)")
[[ \$folder == /etc/intercord-host/* ]] && stat -c '%a %U' "\$folder" >>$work/folders
exec $(command -v openssl) "\$@"
SHIM
chmod 755 "$work"/bin/*
refused 'Run the same command again' env "PATH=$work/bin:$PATH" "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public"
[[ ! -e $etc/host.env ]] || fail 'an unfinished setup looks finished'
refused 'setup first' "${tool[@]}" mongo --check
# No other user of this machine can take the empty database.
install -m 755 "$(readlink -f "$(command -v mongosh)")" "$work/mongosh"
stranger() { runuser -u nobody -- env HOME=/tmp "$work/mongosh" --quiet "mongodb://127.0.0.1:27018/?directConnection=true&serverSelectionTimeoutMS=4000" --eval "$1" >"$work/stranger" 2>&1; }
if stranger 'db.getSiblingDB("admin").createUser({ user: "me", pwd: "me", roles: ["root"] })'; then fail 'a stranger made the first user'; fi
# Nobody gets as far as the port. In a container, where addresses cannot be
# filtered, the database itself refuses.
reason='requires authentication'
[[ $container != none ]] || reason='timed out'
grep -i "$reason" "$work/stranger" >/dev/null || fail "another reason: $(cat "$work/stranger")"
if stranger 'rs.initiate()'; then fail 'a stranger started the replica set'; fi
# Undo works from here too, together with settings from systemctl edit.
mkdir -p /etc/systemd/system/intercord-db.service.d
"${tool[@]}" remove
"${tool[@]}" delete-data $origin
[[ -z $(find /etc /opt /var/lib /run -name '*intercord-host*' -o -name '*intercord-db*' 2>/dev/null) ]] || fail 'undo of an unfinished setup left something'
"${tool[@]}" install "$build" "$mongod"
env "PATH=$work/bin:$PATH" "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public" >/dev/null 2>&1 || true
secret_files() { (cd $etc && sha256sum db-keyfile db-password member-key); }
secret_files >"$work/first-secrets"
# This one finishes, with the same secrets.
"${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public"
secret_files | cmp - "$work/first-secrets" || fail 'a repeated setup changed a key'
[[ $(sort -u "$work/folders") == '700 root' ]] || fail "somebody could read a secret: $(sort -u "$work/folders")"
secrets >"$work/secrets"
grep -qx 'INTERCORD_COMMUNITY_SLUG=community' "$etc/host.env" || fail 'setup did not save the neutral slug'
refused 'already set up' "${tool[@]}" setup $origin https://id.unregisteredzone "$work/id-public"
secrets | cmp - "$work/secrets" || fail 'a refused setup changed something'
[[ $(stat -c '%a %U' /var/lib/intercord-host) == '700 intercord-host' ]] || fail 'the data folder is open'
[[ -z $(find $etc -type f -perm /o+r ! -name '*.env' ! -name signing-public-key ! -name .lock) ]] || fail 'a secret is readable'
refused 'only on a terminal' "${tool[@]}" mongo --init --name 'Retro Games' --join open
script -qec "'${tool[0]}' mongo --init --name 'Retro Games' --join open" /dev/null | tr -d '\r' >"$work/said"
code=$(sed -nE 's/^    ([A-Za-z0-9_-]{43})$/\1/p' "$work/said")
[[ -n $code ]] || fail 'no owner invite'
"${tool[@]}" mongo --check
# The service's user owns the data folder. What it puts there must not make a
# command that runs as root touch anything else.
mkdir -m 755 "$work/victim"
runuser -u intercord-host -- sh -c "cd /var/lib/intercord-host && rmdir objects && ln -s '$work/victim' objects"
"${tool[@]}" mongo --check >/dev/null 2>&1 || true
[[ $(stat -c '%a %U' "$work/victim") == '755 root' ]] || fail 'a link in the data folder changed another folder'
runuser -u intercord-host -- rm /var/lib/intercord-host/objects
# intercord-mongo itself never runs as root.
mv "$(current)/intercord-mongo" "$work/real-mongo"
printf '#!/bin/sh\nid -un\n' >"$(current)/intercord-mongo"
chmod 755 "$(current)/intercord-mongo"
[[ $("${tool[@]}" mongo --check) == intercord-host ]] || fail 'intercord-mongo runs as another user'
mv "$work/real-mongo" "$(current)/intercord-mongo"

echo '== the first message'
systemctl start intercord-host
settle healthy || fail 'the host does not answer'
assert_default community
# A rename publishes both the new name and the explicitly retained old name.
sed -i 's/^INTERCORD_COMMUNITY_SLUG=.*/INTERCORD_COMMUNITY_SLUG=arcade/; /^INTERCORD_COMMUNITY_OLD_SLUGS=/c\INTERCORD_COMMUNITY_OLD_SLUGS=community' "$etc/host.env"
systemctl restart intercord-host
settle healthy || fail 'the renamed host does not answer'
assert_default arcade community
person join "$code"
person post 'before the restart'
for unit in intercord-db intercord-host; do
    pid=$(show $unit MainPID)
    [[ $(ps -o user:20= -p "$pid" | tr -d ' ') == intercord-host ]] || fail "$unit has the wrong user"
    grep -qE '^CapEff:\s+0+$' "/proc/$pid/status" || fail "$unit has capabilities"
done
# Nothing listens to the network, and other users cannot reach the database.
runs_current || fail 'other programs run'
for unit in intercord-db intercord-host; do
    for setting in StartLimitIntervalUSec=0 RestartUSec=5s Restart=always MemoryMax=1073741824 LimitCORE=1; do
        [[ $(show $unit "${setting%%=*}") == "${setting#*=}" ]] || fail "not in force for $unit: $setting"
    done
    calls=" $(show $unit SystemCallFilter) "
    [[ $calls == *' socket '* && $calls != *io_uring* && $calls != *' mount '* ]] || fail "$unit may use other system calls"
    systemd-analyze security --no-pager --threshold=25 $unit >/dev/null || fail "the sandbox of $unit is weaker than it was"
    systemctl enable $unit 2>/dev/null
    [[ $(systemctl is-enabled $unit) == enabled ]] || fail "$unit cannot be enabled"
    systemctl disable $unit 2>/dev/null
done
# Only the database has a port, so no remote control of Erlang either.
# Another MongoDB on this machine is not ours.
listens() { ss -Hltne | grep -E "uid:$(id -u intercord-host)( |\$)"; }
[[ $(listens | awk '{print $4}' | sort | tr '\n' ' ') == '127.0.0.1:27018 ' ]] || fail "it listens elsewhere: $(listens)"

echo '== nobody else can take their places'
answers() { # USER GROUP: whether this user reaches the gateway
    setpriv --reuid="$1" --regid="$2" --clear-groups curl -fsS --max-time 5 -o /dev/null --unix-socket $socket http://localhost/health 2>/dev/null
}
[[ $(stat -c '%a %U %G' /run/intercord-gateway $socket) == $'750 intercord-host intercord-host\n660 intercord-host intercord-host' ]] || fail 'wrong rights'
# The web server is in the group.
answers nobody intercord-host || fail 'the web server cannot reach the gateway'
if answers nobody nogroup; then fail 'another user reaches the gateway'; fi
if setpriv --reuid=nobody --regid=intercord-host --clear-groups touch /run/intercord-gateway/x 2>/dev/null; then fail 'the web server can put something in its folder'; fi
# What else that group may read: only what the gateway writes for itself, and nothing in there.
others=$(find /etc/intercord-host /var/lib/intercord-host /run/intercord-host /run/intercord-gateway -group intercord-host -perm /g+rwx ! -path /run/intercord-gateway ! -path $socket)
[[ -z $others ]] || fail "the group can use: $others"

echo '== only the gateway reaches the thumbnail service'
[[ $(stat -c '%a %U %G' $media) == '660 root intercord' ]] || fail 'wrong rights on the thumbnail socket'
thumbnail 'image/jpeg 512x256'
[[ -z $(show intercord-db SupplementaryGroups) ]] || fail 'the database can use the thumbnail service'
connects() { # USER GROUP [GROUPS]
    setpriv --reuid="$1" --regid="$2" "${3:---clear-groups}" \
        python3 -c "import socket; socket.socket(socket.AF_UNIX).connect('$media')"
}
connects nobody nogroup "--groups=$(getent group intercord | cut -d: -f3)" || fail 'the group does not open the thumbnail service'
refused PermissionError connects nobody nogroup
# The web server's user is in this group.
refused PermissionError connects nobody intercord-host
refused PermissionError connects intercord-host intercord-host

echo '== the thumbnail service sees nothing of the community'
cat >/opt/intercord-host/media-probe.py <<'PYTHON'
import json, os, socket
works = []
def attempt(name, action):
    try:
        action()
        works.append(name)
    except OSError:
        pass
def reach(family, address):
    with socket.socket(family) as client:
        client.settimeout(3)
        client.connect(address)
for file in ("/etc/intercord-host/host.env", "/etc/intercord-host/mongo-uri", "/etc/passwd"):
    attempt(file, lambda: open(file).read())
for folder in ("/var/lib/intercord-host", "/opt/intercord-host/releases", "/run/intercord-host"):
    attempt(folder, lambda: os.listdir(folder))
attempt("database", lambda: reach(socket.AF_UNIX, "/run/intercord-host/mongodb-27018.sock"))
attempt("gateway", lambda: reach(socket.AF_UNIX, "/run/intercord-gateway/web.sock"))
attempt("network", lambda: reach(socket.AF_INET, ("127.0.0.1", 4446)))
print(json.dumps(works), flush=True)
PYTHON
python3 -c 'import socket, time; s = socket.create_server(("127.0.0.1", 4446)); time.sleep(600)' &
listener=$!
sleep 1
[[ $(python3 -I /opt/intercord-host/media-probe.py | tr -cd , | wc -c) == 8 ]] || fail 'the probe does not work without the sandbox either'
probe_unit=/etc/systemd/system/intercord-media@.service.d
mkdir "$probe_unit"
printf '[Service]\nBindReadOnlyPaths=/usr/bin /opt/intercord-host/media-probe.py\nExecPaths=/usr/bin\nExecStart=\nExecStart=/usr/bin/python3 -I /opt/intercord-host/media-probe.py\n' >"$probe_unit/probe.conf"
systemctl daemon-reload
probed() {
    python3 -c "import socket; s = socket.socket(socket.AF_UNIX); s.connect('$media'); print(s.makefile().read(), end='')" >"$work/media" && [[ -s $work/media ]]
}
settle probed || fail 'the probe in the thumbnail service did not run'
[[ $(<"$work/media") == '[]' ]] || fail "the thumbnail service can use: $(<"$work/media")"
kill "$listener"
rm -r "$probe_unit" /opt/intercord-host/media-probe.py
systemctl daemon-reload

echo '== link previews are off until somebody turns them on'
preview_socket=/run/intercord-unfurl.sock
asks() { # What the gateway was told when it started.
    tr '\0' '\n' <"/proc/$(show intercord-host MainPID)/environ" | sed -n 's/^INTERCORD_UNFURL_SOCKET=//p'
}
previews_are_off() {
    [[ -z $(asks) && ! -e $preview_socket && ! -e $etc/link-previews.env ]] &&
        ! systemctl is-enabled --quiet intercord-unfurl.socket
}
previews_are_on() { [[ $(asks) == "$preview_socket" && -S $preview_socket ]] && systemctl is-enabled --quiet intercord-unfurl.socket; }
unfurls() { # The answer to one link, as the gateway's user.
    setpriv --reuid=intercord-host --regid=intercord-host --groups="$(getent group intercord | cut -d: -f3)" \
        python3 -I -c '
import json, socket, struct, sys
with socket.socket(socket.AF_UNIX) as client:
    client.settimeout(15)
    client.connect("/run/intercord-unfurl.sock")
    frame = json.dumps({"version": 1, "url": sys.argv[1]}).encode()
    client.sendall(struct.pack(">I", len(frame)) + frame)
    with client.makefile("rb") as answer:
        print(answer.read(struct.unpack(">I", answer.read(4))[0]).decode())' "$1"
}
previews_are_off || fail 'link previews are on without being asked for'
for wrong in 192.168.1.1 127.0.0.53 192.0.2.53 1.1.1.256 fd00::1 2001:::1 dns.example '' '1.1.1.1 8.8.8.8'; do refused 'not the IP address of a public DNS server' "${tool[@]}" link-previews on "$wrong"; done
refused Usage "${tool[@]}" link-previews on
refused Usage "${tool[@]}" link-previews maybe
previews_are_off || fail 'a refused command turned link previews on'
"${tool[@]}" link-previews on 1.1.1.1 >"$work/said" 2>"$work/warned"
# Where the sandbox cannot close the addresses of this machine, the operator hears it.
if [[ $container == none ]]; then
    if grep -q 'unprivileged container' "$work/warned"; then fail 'a machine is taken for a container'; fi
else
    grep -q 'unprivileged container' "$work/warned" && grep -q 'Only the checks in the' "$work/warned" ||
        fail 'nothing says that the sandbox leaves addresses open here'
fi
grep -q 'each of them sees the IP address of this host' "$work/said" || fail 'nothing says what the sites see'
previews_are_on || fail 'link previews are not on'
[[ $(stat -c '%a %U %G' $preview_socket) == '660 root intercord' ]] || fail 'wrong rights on the link preview socket'
# The program of this version runs in its sandbox and refuses an address inside.
[[ $(unfurls https://127.0.0.1/) == '{"version":1,"status":"refused","reason":"url_refused"}' ]] || fail 'the link preview fetcher does not run'
echo '== the link preview fetcher sees nothing of the community'
cat >/opt/intercord-host/unfurl-probe.py <<'PYTHON'
import json, os, socket
works = []
def attempt(name, action):
    try:
        action()
        works.append(name)
    except OSError:
        pass
def reach(path):
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(path)
for file in ("/etc/intercord-host/host.env", "/etc/intercord-host/mongo-uri"):
    attempt(file, lambda: open(file).read())
for folder in ("/etc/intercord-host", "/var/lib/intercord-host", "/var/backups", "/run/intercord-host"):
    attempt(folder, lambda: os.listdir(folder))
attempt("database", lambda: reach("/run/intercord-host/mongodb-27018.sock"))
attempt("gateway", lambda: reach("/run/intercord-gateway/web.sock"))
print(json.dumps(works), flush=True)
PYTHON
[[ $(python3 -I /opt/intercord-host/unfurl-probe.py | tr -cd , | wc -c) == 7 ]] || fail 'the probe does not work without the sandbox either'
probe_unit=/etc/systemd/system/intercord-unfurl@.service.d
mkdir "$probe_unit"
printf '[Service]\nExecPaths=/usr/bin\nExecStart=\nExecStart=/usr/bin/python3 -I /opt/intercord-host/unfurl-probe.py\n' >"$probe_unit/probe.conf"
systemctl daemon-reload
unfurl_probed() {
    python3 -c "import socket; s = socket.socket(socket.AF_UNIX); s.connect('$preview_socket'); print(s.makefile().read(), end='')" >"$work/unfurl" && [[ -s $work/unfurl ]]
}
settle unfurl_probed || fail 'the probe in the link preview fetcher did not run'
[[ $(<"$work/unfurl") == '[]' ]] || fail "the link preview fetcher can use: $(<"$work/unfurl")"
rm -r "$probe_unit" /opt/intercord-host/unfurl-probe.py
systemctl daemon-reload
person resume
"${tool[@]}" status | grep -F 'Linked sites see the address of this host' >/dev/null || fail 'status does not name link previews'

echo '== the host works without the thumbnail service'
systemctl stop intercord-media.socket
mkdir "$work/media-units"
mv /etc/systemd/system/intercord-media* "$work/media-units/"
systemctl daemon-reload
systemctl restart intercord-host
settle healthy || fail 'the host needs the thumbnail service'
person resume
person read 'before the restart'
thumbnail ':unavailable'
mv "$work"/media-units/* /etc/systemd/system/
systemctl daemon-reload
systemctl stop intercord-host intercord-db
for folder in /run/intercord-gateway /run/intercord-host; do
    [[ ! -e $folder ]] || fail "$folder is left"
    if runuser -u nobody -- mkdir $folder 2>/dev/null; then fail "another user can take $folder"; fi
done
# The port of MongoDB can be taken. Then the database does not start, and nobody connects.
runuser -u nobody -- python3 -c '
import socket
server = socket.create_server(("127.0.0.1", 27018))
print("ready", flush=True)
while True:
    print("somebody connected", server.accept()[1], flush=True)' >"$work/taken" 2>&1 &
settle grep -x ready "$work/taken" || fail 'the port could not be taken'
systemctl start intercord-host
sleep 15
[[ $(<"$work/taken") == ready ]] || fail "it connected to another program: $(cat "$work/taken")"
if healthy; then fail 'the host works without its database'; fi
pkill -u nobody -f create_server
settle healthy || fail 'the host did not recover'
person resume
person read 'before the restart'
if runuser -u nobody -- test -e /run/intercord-host/mongodb-27018.sock; then fail 'another user sees the socket'; fi
# A worker that runs as another user than the database says so, whether the
# folder of the socket is closed or only the socket.
chmod 711 "$work"
install -o nobody -m 400 $etc/mongo-uri "$work/other-uri"
as_other() {
    script -qec "runuser -u nobody -- env -i INTERCORD_ORIGIN=$origin INTERCORD_COMMUNITY_ID=0194ad36-298f-7b7a-aee5-a860e50fef24 \
        INTERCORD_MONGO_URI_FILE=$work/other-uri /opt/intercord-host/current/intercord-mongo --init --name Other --join open" /dev/null
}
refused 'runs as another system user' as_other
chmod 711 /run/intercord-host
refused 'runs as another system user' as_other
chmod 700 /run/intercord-host

echo '== daily backups'
saved=/var/backups/intercord-host
timer=intercord-backup.timer
stamp=/var/lib/systemd/timers/stamp-$timer
made() { (cd $saved && ls -d intercord-* 2>/dev/null) || true; }
says() { # STATUS TEXT: what the command status answers
    local status=0
    "${tool[@]}" status >"$work/status" 2>&1 || status=$?
    [[ $status == "$1" ]] && grep -F -- "$2" "$work/status" >/dev/null || fail "status is $status: $(cat "$work/status")"
}
if systemctl is-enabled $timer 2>/dev/null || systemctl is-active --quiet $timer; then fail 'nobody asked for daily backups'; fi
says 0 'Daily backups are off.'
says 0 'There is no backup without problems.'
for wrong in 0 1001 x -1 ''; do refused 'KEEP is a number' "${tool[@]}" daily-backups on "$wrong" 05:00; done
for wrong in soon --version 2020-01-01 '05:00%i' $'05:00\nUnit=x.service'; do refused 'does not know this time' "${tool[@]}" daily-backups on 7 "$wrong"; done
for wrong in hourly '0/5:00' 'Sun 05:00,06:00' '*-12-24 22:00,30'; do refused 'too often' "${tool[@]}" daily-backups on 7 "$wrong"; done
refused Usage "${tool[@]}" daily-backups off 7
[[ ! -e $etc/backup.env && ! -e $saved ]] || fail 'a refused command changed something'
"${tool[@]}" daily-backups on >"$work/said"
grep 'MB are\|room for\|do not survive this disk' "$work/said"
systemd-analyze verify /etc/systemd/system/intercord-backup.{service,timer}
[[ $(systemctl is-enabled $timer) == enabled && $(<$etc/backup.env) == INTERCORD_BACKUP_KEEP=7 ]] || fail 'daily backups are not on'
[[ $(stat -c '%a %U' $saved) == '700 intercord-host' ]] || fail 'the folder for backups is open'
next() { date -d "$(TZ=UTC show $timer NextElapseUSecRealtime)" +%s; }
planned=$(next)
[[ $(date -d "@$planned" +%H:%M) == @(04|05):* ]] || fail "not at a quiet time: $(date -d "@$planned")"
systemctl restart $timer
[[ $(next) == "$planned" ]] || fail 'another time every day'
[[ -z $(made) ]] || fail 'a backup that nobody asked for'

person upload
[[ $(show intercord-backup StartLimitIntervalUSec) == 4h && $(show intercord-backup StartLimitBurst) == 3 ]] || fail 'other limits'
systemctl start intercord-backup || fail 'no backup in the sandbox'
[[ $(made | wc -l) == 1 ]] || fail 'no backup'
says 0 'Last backup without problems: '
says 0 '0 hours ago'
"${tool[@]}" mongo --check-backup "$saved/$(made)"
systemd-analyze security --no-pager --threshold=5 intercord-backup >/dev/null || fail 'the sandbox of the backup is weaker than it was'
# Quicker attempts, and as many as this test needs.
mkdir -p /etc/systemd/system/{intercord-backup.service,$timer}.d
printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nRestartSec=1\n' >/etc/systemd/system/intercord-backup.service.d/test.conf
printf '[Timer]\nRandomizedDelaySec=0\nAccuracySec=1\n' >/etc/systemd/system/$timer.d/test.conf
systemctl daemon-reload

# The machine was off at the planned time.
systemctl stop $timer
touch -d '3 days ago' $stamp
systemctl start $timer
caught_up() { [[ $(made | wc -l) == 2 && $(show intercord-backup ActiveState) == inactive ]]; }
settle caught_up || fail 'the timer did not catch up'
"${tool[@]}" daily-backups on 2 '0/6:00' >/dev/null
[[ $(($(next) % 21600)) == 0 ]] || fail 'not every six hours'
# Every few seconds, so that this takes no days. Two stay, the newest ones.
printf 'OnCalendar=\nOnCalendar=*:*:0/3\n' >>/etc/systemd/system/$timer.d/test.conf
mv /etc/systemd/system/$timer.d/{test,zz}.conf
systemctl daemon-reload
systemctl restart $timer
made >"$work/made"
turned_over() { [[ $(show intercord-backup ActiveState) == inactive ]] && ! made | grep -xFf "$work/made" >/dev/null; }
settle turned_over || fail 'the old backups are still there'
[[ $(made | wc -l) == 2 ]] || fail "not two: $(made)"
person post 'while the community is saved'
printf '[Timer]\nRandomizedDelaySec=0\nAccuracySec=1\n' >/etc/systemd/system/$timer.d/zz.conf
"${tool[@]}" daily-backups on 1 'Sun 05:00'
[[ $(date -d "@$(next)" '+%a %H:%M:%S') == 'Sun 05:00:00' ]] || fail 'not at the chosen time'
idle() { [[ $(show intercord-backup ActiveState) == @(inactive|failed) ]]; }
settle idle

# Another run holds the lock.
exec 9>>"$(echo $saved/.intercord-*.lock)"
flock 9
refused 'Another backup of this community is running' "${tool[@]}" backup
exec 9>&-

# An old backup, from this day of 2020 or another time, and as good as new.
community=$(sed -n 's/^INTERCORD_COMMUNITY_ID=//p' $etc/host.env)
old() { # TIME
    local path=$saved/intercord-$community-${1//[-:.]/}
    cp -a "$saved/$(made | tail -n 1)" "$path"
    sed -i -E "s/(\"takenAt\": \")[^\"]*/\1$1/" "$path/manifest.json"
    (cd "$path" && sha256sum manifest.json >manifest.sha256)
    chown -R intercord-host:intercord-host "$path"
    echo "$path"
}
# One of a wrong clock is not the last good one.
later=$(old 2099-01-01T00:00:00.000Z)
says 0 '0 hours ago'
says 0 'Backups with a time in the future, which count for nothing here: 1'
if grep '^Last.*2099' "$work/status"; then fail 'the last backup is from the future'; fi
rm -r "$later"
if [[ $container == none ]]; then
    # Nobody can delete these four, or should. The fifth goes, every night.
    other=$(old 2020-01-01T04:00:00.000Z)
    chown nobody "$other"
    chmod 777 "$other"
    inner=$(old 2020-01-02T04:00:00.000Z)
    mount --bind "$inner/files" "$inner/files"
    outer=$(old 2020-01-03T04:00:00.000Z)
    mount --bind "$outer" "$outer"
    fixed=$(old 2020-01-04T04:00:00.000Z)
    chattr +i "$fixed/rows/audit.bson"
    find "$other" "$inner" "$outer" "$fixed" -printf '%p %s %T@\n' | sort >"$work/protected"
    for _ in 1 2; do
        gone=$(old 2020-01-05T04:00:00.000Z)
        systemctl start intercord-backup || fail 'a protected backup stops the others'
        [[ ! -e $gone && $(made | wc -l) == 5 ]] || fail "not only the protected ones are left: $(made)"
        find "$other" "$inner" "$outer" "$fixed" -printf '%p %s %T@\n' | sort | cmp - "$work/protected" || fail 'a protected backup was changed'
    done
    # The rest of a run that was stopped, with a mount in it.
    left=$saved/.partial-${inner##*/}
    umount "$inner/files"
    mv "$inner" "$left"
    mkdir -m 700 "$work/mounted"
    echo mine >"$work/mounted/$(printf %064d 1)"
    chown -R intercord-host "$work/mounted"
    mount --bind "$work/mounted" "$left/files"
    "${tool[@]}" backup >"$work/said" 2>&1 || fail 'a leftover stops a backup'
    grep -F "$left" "$work/said" >/dev/null || fail 'nobody hears of a leftover'
    if systemctl start intercord-backup; then fail 'a leftover is no reason to look'; fi
    [[ $(cat "$work"/mounted/*) == mine ]] || fail 'something in another mount was deleted'
    umount "$left/files" "$outer"
    chattr -i "$fixed/rows/audit.bson"
    systemctl start intercord-backup || fail 'no backup'
    [[ ! -e $left && $(made | wc -l) == 2 ]] || fail "more is left: $(ls -A $saved)"
    rm -r "$other"
fi

# With a problem nothing is removed, and there is no second attempt.
lost=$(find /var/lib/intercord-host/objects -name '*.blob' | head -n 1)
mv "$lost" "$work/lost.blob"
made >"$work/made"
for _ in 1 2; do
    if systemctl start intercord-backup 2>/dev/null; then fail 'a problem went unnoticed'; fi
    [[ $(show intercord-backup ExecMainStatus) == 1 && $(show intercord-backup ActiveState) == failed ]] || fail 'another attempt after a problem'
done
[[ $(made | wc -l) == $(($(wc -l <"$work/made") + 2)) && -z $(made | comm -13 - "$work/made") ]] || fail 'a backup was removed in spite of a problem'
says 1 'FAILED or found problems'
says 1 "0 hours ago, $saved/$(tail -n 1 "$work/made")"
says 1 'A newer one has problems'
# The result is lost when the machine restarts, but not the time.
systemctl reset-failed intercord-backup
systemctl stop $timer
# Times are compared in whole seconds.
sleep 2
touch -d '1 hour ago' $etc/backup.env
touch $stamp
systemctl start $timer
says 1 'is not there or has problems'
mv "$work/lost.blob" "$lost"

# Without the database it tries again, and never starts it by itself.
made >"$work/made"
systemctl stop intercord-host intercord-db
if systemctl start intercord-backup 2>/dev/null; then fail 'a backup without a database'; fi
waits() { [[ $(show intercord-backup SubState) == auto-restart* ]]; }
sleep 3
printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nRestartSec=20\n' >/etc/systemd/system/intercord-backup.service.d/test.conf
systemctl daemon-reload
# From now on, 20 seconds lie between two attempts.
sleep 3
settle waits || fail 'no other attempt'
says 1 'The last attempt made no backup.'
[[ $(show intercord-db ActiveState) == inactive ]] || fail 'it started the database'
made | cmp - "$work/made" || fail 'a failed run removed a backup'
systemctl start intercord-db intercord-host
settle healthy || fail 'the host does not answer'
one() { [[ $(made | wc -l) == 1 && $(show intercord-backup ActiveState) == inactive ]]; }
settle one || fail 'no backup after the database came back'
says 0 'Last backup without problems'
rm /etc/systemd/system/intercord-backup.service.d/test.conf
printf '[Service]\nRestartSec=1\n' >/etc/systemd/system/intercord-backup.service.d/test.conf
systemctl daemon-reload
systemctl reset-failed intercord-backup 2>/dev/null || true
systemctl stop intercord-host intercord-db
began=$(date +%s)
if systemctl start intercord-backup 2>/dev/null; then fail 'a backup without a database'; fi
gave_up() { [[ $(show intercord-backup ActiveState) == failed ]]; }
settle gave_up || fail 'it never gives up'
attempts=$(journalctl --no-pager -o cat --since "@$began" -u intercord-backup | grep -c 'No backup was made' || true)
[[ $attempts == 3 ]] || fail "attempts: $attempts"
systemctl start intercord-db intercord-host
settle healthy || fail 'the host does not answer'
rm -r /etc/systemd/system/intercord-backup.service.d
systemctl daemon-reload
systemctl reset-failed intercord-backup

if [[ $container == none ]]; then
    # 1024 MB stay free, first for the rows and then for the files.
    full() { # SIZE[,OPTION]
        mount -t tmpfs -o "size=$1,mode=700,uid=$(id -u intercord-host),gid=$(id -g intercord-host)" tmpfs $saved
    }
    # What it needs tells when it stopped: before the rows, or before the files.
    for full in 1000m:'This needs 0 MB' 1026m:'This needs 4 MB' 1040m,nr_inodes=900:'more files, however small'; do
        full "${full%%:*}"
        refused "${full#*:}" "${tool[@]}" backup
        [[ -z $(ls -A $saved | grep -v '\.lock$') ]] || fail "something is left: $(ls -A $saved)"
        umount $saved
    done
    # Or while it saves the rows, here of 30 MB.
    rows() {
        INTERCORD_URI=$(<$etc/mongo-uri) mongosh --quiet --nodb --norc --eval '
            const { messages } = new Mongo(process.env.INTERCORD_URI).getDB("intercord");
            const many = { test: "a full disk" }, row = messages.findOne();
            if (process.env.MANY) for (let i = 0; i < 30; i++)
                messages.insertOne({ ...row, ...many, _id: { ...row._id, seq: Long.fromNumber(900000 + i) }, content: "x".repeat(1000000) });
            else messages.deleteMany(many);' >/dev/null
    }
    MANY=1 rows || fail 'no large rows'
    full 1030m
    refused 'This needs 17 MB' "${tool[@]}" backup
    [[ -z $(ls -A $saved | grep -v '\.lock$') ]] || fail "something is left: $(ls -A $saved)"
    umount $saved
    rows
    full 1040m
    "${tool[@]}" backup >/dev/null || fail 'there is room enough'
    umount $saved
    person resume
    person post 'on a full disk'
fi
"${tool[@]}" daily-backups off
if systemctl is-enabled $timer 2>/dev/null || systemctl is-active --quiet $timer; then fail 'daily backups are still on'; fi
[[ ! -e $etc/backup.env && ! -e $stamp && $(made | wc -l) == 1 ]] || fail 'off did too little or too much'
says 0 'Daily backups are off.'
rm -r /etc/systemd/system/$timer.d
systemctl daemon-reload
"${tool[@]}" daily-backups on 3 >/dev/null
# As after a restart of the machine, before the first run.
systemctl restart $timer
says 0 'Daily backups are on.'

echo '== the sandboxes'
mkdir -p /home/probe /opt/intercord-host/probe-folder
chown intercord-host /opt/intercord-host/probe-folder
install -m 644 "$here/probe.py" /opt/intercord-host/probe.py
runuser -u intercord-host -- sh -c 'cd /var/lib/intercord-host && printf "#!/bin/sh\nexit 0\n" >probe-program && chmod 700 probe-program'
[[ $container != none ]] || sysctl -q -w kernel.io_uring_disabled=0
ip address add 169.254.7.7/32 dev lo
python3 -c 'import socket, time; s = socket.create_server(("169.254.7.7", 4445)); time.sleep(600)' &
listener=$!
sleep 1
runuser -u intercord-host -- python3 -I /opt/intercord-host/probe.py 2>&1 | sed 's/^probe //' >"$work/outside"
systemctl stop intercord-host intercord-db
for unit in intercord-db intercord-host intercord-backup; do
    mkdir -p /etc/systemd/system/$unit.service.d
    printf '[Service]\nExecStart=\nExecStart=/usr/bin/python3 -I /opt/intercord-host/probe.py\nExecPaths=/usr/bin\nRestart=no\n' \
        >/etc/systemd/system/$unit.service.d/probe.conf
    systemctl daemon-reload
    systemctl start $unit || true
    run=$(show $unit InvocationID)
    probed() { journalctl --no-pager -o cat "_SYSTEMD_INVOCATION_ID=$run" | sed -n 's/^probe //p' | grep .; }
    settle probed || fail "the probe in $unit did not run"
    probed >"$work/inside"
    python3 - "$work" "$container" $unit <<'PY' || fail "the sandbox of $unit lets it do more"
import json, sys
outside, inside = (json.load(open(f"{sys.argv[1]}/{name}")) for name in ("outside", "inside"))
print("outside", outside, "\ninside ", inside)
filtered = sys.argv[2] == "none"
if filtered:
    assert len(outside["works"]) == 13
unfiltered = [] if filtered else ["reach the internet", "reach a link-local address"]
# The backup has no network at all, and may only read the data.
works = [] if sys.argv[3] == "intercord-backup" else [*unfiltered, "write its data"]
assert inside == {"works": works, "NoNewPrivs": "1", "Seccomp": "2", "CapBnd": "0000000000000000", "dump": 0}
PY
    rm -r "/etc/systemd/system/${unit:?}.service.d"
done
kill "$listener"
ip address del 169.254.7.7/32 dev lo
rm -r /opt/intercord-host/probe-folder /opt/intercord-host/probe.py /var/lib/intercord-host/probe-program
systemctl daemon-reload
systemctl reset-failed intercord-db intercord-host intercord-backup 2>/dev/null || true
systemctl start intercord-db intercord-host
settle healthy || fail 'no answer after the probes'

if [[ $container == none ]]; then
echo '== a crash leaves no key and no message on the disk'
# Take the dump as apport and systemd-coredump do, through a pipe.
printf '#!/bin/sh\ncat >%s/core\nmv %s/core %s/core-done\n' "$work" "$work" "$work" >"$work/save-core"
chmod 755 "$work/save-core"
pattern=$(cat /proc/sys/kernel/core_pattern)
crash() { # UNIT: end it as a program error would, with a message in memory
    rm -f "$work/core-done"
    person resume
    person post 'a message in memory'
    person read 'a message in memory'
    echo "|$work/save-core" >/proc/sys/kernel/core_pattern
    kill -ABRT "$(show "$1" MainPID)"
    for _ in {1..50}; do [[ ! -s $work/core-done ]] || break; sleep 0.1; done
    echo "$pattern" >/proc/sys/kernel/core_pattern
    settle healthy || fail "no answer after $1 crashed"
}
in_dump() { # what it holds
    python3 - "$work/core-done" <<'PY'
import mmap, sys
with open(sys.argv[1], "rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as core:
    secrets = {name: open("/etc/intercord-host/" + name, "rb").read() for name in ("db-keyfile", "db-password", "member-key")}
    secrets["message"] = b"a message in memory"
    print(",".join(name for name, value in secrets.items() if core.find(value) >= 0))
PY
}
for unit in intercord-db intercord-host; do
    crash $unit
    [[ ! -e $work/core && ! -e $work/core-done ]] || fail "a crash of $unit writes a dump to disk"
    # With the usual settings the same crash writes the message down.
    mkdir -p /etc/systemd/system/$unit.service.d
    printf '[Service]\nLimitCORE=0\nCoredumpFilter=default\n' >/etc/systemd/system/$unit.service.d/dump.conf
    systemctl daemon-reload
    systemctl restart $unit
    settle healthy || fail 'no answer after a restart'
    crash $unit
    [[ $(in_dump) == *message* ]] || fail "no message in a dump of $unit with other settings either"
    rm -r "/etc/systemd/system/${unit:?}.service.d"
    systemctl daemon-reload
    systemctl restart $unit
    settle healthy || fail 'no answer after a restart'
done
fi
person resume

echo '== everything restarts'
systemctl stop intercord-host intercord-db
systemctl start intercord-host
settle healthy || fail 'no answer after a restart'
person resume
person read 'before the restart'

# returned UNIT PID: a new process runs, and the host answers by itself.
echo '== the database is killed'
gateway=$(show intercord-host MainPID)
returned() { [[ $(show intercord-db MainPID) != "$1" && $(show intercord-db ActiveState) == active ]] && healthy; }
pid=$(show intercord-db MainPID)
kill -KILL "$pid"
settle returned "$pid" || fail 'the host did not recover'
# The same session goes on, because the gateway never stopped.
person post 'after a crash'
person read 'before the restart'
[[ $(show intercord-host MainPID) == "$gateway" ]] || fail 'the gateway was restarted'

echo '== the database uses too much memory'
systemctl set-property --runtime intercord-db MemoryMax=120M MemorySwapMax=0
pid=$(show intercord-db MainPID)
INTERCORD_URI=$(<$etc/mongo-uri) mongosh --quiet --nodb --norc --eval '
    const db = new Mongo(process.env.INTERCORD_URI).getDB("intercord");
    for (let i = 0; i < 400; i++) db.memory_test.insertMany(Array.from({ length: 20 }, () => ({ text: "x".repeat(100000) + Math.random() })));
' >/dev/null 2>&1 || true
# Without -q: grep would stop reading early, and the pipe would count as failed.
out_of_memory() { journalctl --no-pager -o cat -u intercord-db | grep "result 'oom-kill'" >/dev/null; }
settle out_of_memory || fail 'it was not ended for its memory use'
systemctl revert intercord-db
settle returned "$pid" || fail 'the host did not recover'
person post 'after too much memory'
person read 'after a crash'
[[ $(show intercord-host MainPID) == "$gateway" ]] || fail 'the gateway was restarted'

echo '== update and go back'
# An old host has no slug setting. Its saved /retro links must survive the
# first install of a version that supports configurable slugs.
sed -i '/^INTERCORD_COMMUNITY_SLUG=/d; /^INTERCORD_COMMUNITY_OLD_SLUGS=/d' "$etc/host.env"
secrets >"$work/secrets"
# It has no thumbnail service either.
systemctl stop intercord-host intercord-media.socket
systemctl disable --now intercord-unfurl.socket
rm "$(current)"/{intercord-{media,unfurl},units/intercord-{media,unfurl,backup}*} /etc/systemd/system/intercord-{media,unfurl}*
# Nor daily backups, which stay wanted.
systemctl disable --now $timer
rm /etc/systemd/system/intercord-backup*
wanted() { systemctl is-enabled --quiet $timer && systemctl is-active --quiet $timer; }
rm -r /usr/local/lib/intercord /var/lib/intercord-media
groupdel intercord
sed -i '/intercord-media/d; /link-previews/d; /^SupplementaryGroups=/d' "$(current)/units/intercord-host.service"
cp "$(current)/units/intercord-host.service" /etc/systemd/system/
systemctl daemon-reload
systemctl start intercord-host
settle healthy || fail 'the old host does not answer'
[[ -z $(asks) ]] || fail 'the old host knows link previews'
old=$(current) pid=$(show intercord-host MainPID)
cp -a "$build" "$work/unfinished"
rm "$work/unfinished/intercord-media"
refused 'not a finished build' "${tool[@]}" install "$work/unfinished" "$mongod"
[[ $(current) == "$old" && $(show intercord-host MainPID) == "$pid" ]] || fail 'an unfinished build touched the running host'
before=$(readlink /opt/intercord-host/current)
"${tool[@]}" install "$build" "$mongod"
[[ $(readlink /opt/intercord-host/current) != "$before" ]] || fail 'no new version'
runs_current || fail 'an old program still runs after an update'
wanted || fail 'an update forgot the daily backups'
previews_are_on || fail 'an update forgot the link previews'
assert_default retro
thumbnail 'image/jpeg 512x256'
"${tool[@]}" rollback >"$work/said" 2>&1
grep 'makes no link previews' "$work/said" || fail 'link previews stop without a word'
grep 'makes no daily backups' "$work/said" || fail 'daily backups stop without a word'
[[ $(current) == "$old" ]] || fail 'not the version without the thumbnail service'
[[ -z $(find /etc/systemd/system /run -name 'intercord-media*' -o -name 'intercord-unfurl*' -o -name 'intercord-backup*') ]] || fail 'the older version still has the thumbnail service'
person resume
person read 'after a crash'
"${tool[@]}" rollback
wanted || fail 'going forward forgot the daily backups'
previews_are_on || fail 'going forward forgot the link previews'
thumbnail 'image/jpeg 512x256'
installed >"$work/installed"
"${tool[@]}" install "$build" "$mongod"
installed | diff "$work/installed" - || fail 'installing the same version again changed something'
good=$(current)
person resume
person read 'after a crash'
cp -a "$build" "$work/broken"
printf '#!/bin/sh\nexit 1\n' >"$work/broken/gateway/bin/intercord_host"
# Twice, so that a second failure does not push out the last good version.
for _ in 1 2; do refused 'does not work' "${tool[@]}" install "$work/broken" "$mongod"; done
"${tool[@]}" rollback
[[ $(current) == "$good" ]] || fail 'not the last good version'
runs_current || fail 'going back did not start the good version'
person resume
person read 'after a crash'
secrets | cmp - "$work/secrets" || fail 'an update changed a key'

echo '== an update that needs an upgrade'
# As in a community from before the first upgrade.
INTERCORD_URI=$(<$etc/mongo-uri) mongosh --quiet --nodb --norc --eval '
    const db = new Mongo(process.env.INTERCORD_URI).getDB("intercord");
    if (db.upgrades.deleteMany({}).deletedCount < 1) throw new Error("no finished upgrade");
' >/dev/null || fail 'the upgrade could not be taken back'
refused 'does not work' "${tool[@]}" install "$build" "$mongod"
journalctl --no-pager -o cat -u intercord-host | grep 'This community needs an upgrade' >/dev/null || fail 'the journal does not name the upgrade'
# The steps of the guide.
systemctl stop intercord-host intercord-db
systemctl start intercord-db
settle "${tool[@]}" mongo --upgrade || fail 'no upgrade'
"${tool[@]}" mongo --check
systemctl start intercord-host
settle healthy || fail 'the host does not answer after the upgrade'
person resume
person read 'after a crash'

echo '== the journal'
# MongoDB would write a slow change into its log, with the new content.
INTERCORD_URI=$(<$etc/mongo-uri) mongosh --quiet --nodb --norc --eval '
    const db = new Mongo(process.env.INTERCORD_URI).getDB("intercord");
    for (let i = 0; i < 20; i++) db.slow_test.insertMany(Array.from({ length: 5000 }, () => ({ content: "short" })));
    const began = Date.now();
    db.slow_test.updateMany({}, { $set: { content: "a slow message" } });
    if (Date.now() - began < 200) throw new Error("too fast");
    if (db.slow_test.findOne().content !== "a slow message") throw new Error("not changed");
    db.slow_test.drop();
    // Left by the test of the memory limit. A backup refuses collections that it does not know.
    db.memory_test.drop();
' >/dev/null || fail 'the slow change did not work'
journalctl --no-pager -o cat -u intercord-db -u intercord-host >"$work/journal"
for secret in "$(<$etc/db-password)" "$(<$etc/db-keyfile)" "$code" "$(xxd -p -c 64 $etc/member-key)" 'before the restart' 'a slow message' 'a message in memory'; do
    if grep -qF -- "$secret" "$work/journal"; then fail 'the journal holds a secret or a message'; fi
done

echo '== remove, install again, then delete'
refused 'remove first' "${tool[@]}" delete-data $origin
chown root /var/backups/intercord-host
refused 'is not writable for the user of the host' "${tool[@]}" remove
systemctl is-active --quiet intercord-host || fail 'a refused remove stopped the host'
chown intercord-host /var/backups/intercord-host
# Another backup is running, and one was stopped before.
unfinished() {
    left=$saved/.partial-intercord-$community-20200101T040000000Z
    cp -a "$saved/$(made | tail -n 1)" "$left"
    flock "$saved/.intercord-$community.lock" sleep 4 &
    sleep 1
}
unfinished
began=$(date +%s)
"${tool[@]}" remove
[[ $(($(date +%s) - began)) -ge 2 ]] || fail 'remove did not wait for a backup'
[[ ! -e $left ]] || fail 'remove left an unfinished backup'
secrets | cmp - "$work/secrets" || fail 'remove changed a key'
[[ -z $(find /etc/systemd/system /var/lib/systemd -name '*intercord*') ]] || fail 'remove left a unit'
"${tool[@]}" install "$build" "$mongod"
systemctl start intercord-host
settle healthy || fail 'no answer after installing again'
wanted || fail 'installing again forgot the daily backups'
previews_are_on || fail 'installing again forgot the link previews'
"${tool[@]}" link-previews off
previews_are_off || fail 'link previews are still on'
"${tool[@]}" link-previews on 1.1.1.1 >/dev/null
systemctl start intercord-backup || fail 'no backup after installing again'
person resume
person read 'before the restart'
"${tool[@]}" remove
refused 'another address' "${tool[@]}" delete-data https://other.unregisteredzone
[[ -d /var/lib/intercord-host/db ]] || fail 'a refused delete removed data'
unfinished
"${tool[@]}" delete-data $origin
[[ ! -e $left ]] || fail 'delete-data left an unfinished backup'
[[ -z $(find /etc /opt /var/lib /run /usr/local -name '*intercord*' 2>/dev/null) ]] || fail 'something is left'
[[ -n $(made) ]] || fail 'the backups are gone'
rm -r $saved
[[ -z $(pgrep -u intercord-host 2>/dev/null) ]] || fail 'something still runs'
if getent passwd intercord-host >/dev/null; then fail 'the user is left'; fi
rm -rf -- "${work:?}"
echo 'All checks passed.'
