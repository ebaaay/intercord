#!/usr/bin/env bash
# Installs the sign-in service as deploy/identity/README.md describes and checks
# it under its unit. It changes the system, so it only runs on a disposable
# hosted runner. Discord is a stand-in on this machine.
#   sudo deploy/identity/test/units.sh NODE
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs a service.' >&2
    exit 1
fi

node=${1:?usage: units.sh NODE}
here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
root=$(readlink -f -- "$here/../../..")
work=$(mktemp -d)
tool=("$root/deploy/identity/intercord-id.sh")
issuer=https://signin.unregisteredzone
socket=/run/intercord-id/web.sock
trap 'status=$?; if ((status)); then systemctl status --no-pager -l intercord-id || true; journalctl --no-pager -n 40 -u intercord-id; fi; exit $status' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
# The command must fail and say this.
refused() {
    local text=$1
    shift
    if "$@" >"$work/refused" 2>&1; then fail "not refused: $*"; fi
    grep -qF -- "$text" "$work/refused" || fail "another reason: $(cat "$work/refused")"
}
show() { systemctl show -p "$1" --value intercord-id; }
settle() { for _ in {1..100}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.1; done; return 1; }
# An unprivileged container may not filter addresses, and shares the place for
# crash dumps with its host.
container=$(systemd-detect-virt --container || true)
hashes() { (cd /etc/intercord-id/keys && sha256sum signing-key member-key session-key cert.pem key.pem); }
opens() { "$node" "$here/people.mjs" $socket | grep -qx open; }

echo '== install and keys'
chmod 755 "$work"
cp -r "$root/deploy" "$work/deploy"
refused 'as root' runuser -u nobody -- "$work/deploy/identity/intercord-id.sh" remove
refused 'Run intercord-id.sh install first' "${tool[@]}" create-keys "$root/deploy/identity/settings.example.json"
printf '#!/bin/sh\necho false\n' >"$work/old-node"
chmod 755 "$work/old-node"
refused 'older than Node 24' "${tool[@]}" install "$work/old-node"
# The last version before the limit, and a program of the dependency that wants
# to run as root while it is installed.
cat >"$work/node-23" <<SH
#!/bin/sh
exec "$node" -e 'Object.defineProperty(process, "versions", { value: { node: "23.99.0" } }); console.log(eval(process.argv[1]))' "\$2"
SH
chmod 755 "$work/node-23"
[[ $("$work/node-23" -p process.versions.node) == 23.99.0 ]] || fail 'this is not Node 23'
refused 'older than Node 24' "${tool[@]}" install "$work/node-23"
mkdir "$work/scripts"
cp -r "$root/deploy" "$work/scripts/deploy"
mkdir "$work/scripts/services"
cp -r "$root/services/identity" "$work/scripts/services/identity"
"$node" -e '
    const fs = require("fs"), [, file, mark] = process.argv, settings = JSON.parse(fs.readFileSync(file));
    settings.scripts.preinstall = settings.scripts.postinstall = "touch " + mark;
    fs.writeFileSync(file, JSON.stringify(settings));
' "$work/scripts/services/identity/package.json" "$work/script-ran"
"$work/scripts/deploy/identity/intercord-id.sh" install "$node"
[[ ! -e $work/script-ran ]] || fail 'npm ran a script of a package as root'
"${tool[@]}" install "$node"
systemd-analyze verify /etc/systemd/system/intercord-id.service
[[ ! -e /opt/intercord-id/current/src/privateStaging.mjs ]] || fail 'test code was installed'
refused 'rejected: issuer' "${tool[@]}" create-keys "$root/deploy/identity/settings.example.json"
[[ -z $(find /etc/intercord-id -mindepth 1 ! -name .lock) ]] || fail 'a refused run left something behind'
# Undo without keys, and keys that differ each time.
"${tool[@]}" remove >/dev/null
"${tool[@]}" delete-keys $issuer
[[ ! -e /etc/intercord-id && -z $(getent passwd intercord-id) ]] || fail 'undo without keys left something'
"${tool[@]}" install "$node" >/dev/null
sed -e "s#https://id.example#$issuer#" -e 's#community.example#host.unregisteredzone#g' \
    "$root/deploy/identity/settings.example.json" >"$work/settings.json"
"${tool[@]}" create-keys "$work/settings.json" >/dev/null
sha256sum /etc/intercord-id/keys/{signing,member,session}-key | cut -d' ' -f1 >"$work/hashes"
"${tool[@]}" remove >/dev/null
"${tool[@]}" delete-keys $issuer >/dev/null
"${tool[@]}" install "$node" >/dev/null
# Private keys of a run that was killed go away.
mkdir -m 700 /etc/intercord-id/.keys-killed /etc/intercord-id/.certificate-killed
"${tool[@]}" create-keys "$work/settings.json" | tee "$work/said"
sha256sum /etc/intercord-id/keys/{signing,member,session}-key | cut -d' ' -f1 >>"$work/hashes"
[[ $(sort -u "$work/hashes" | wc -l) == 6 ]] || fail 'two keys are the same'
[[ -z $(find /etc/intercord-id -name '.*-*') ]] || fail 'leftovers of a killed run'
openssl x509 -noout -checkend 300000000 -in /etc/intercord-id/public/cert.pem >/dev/null || fail 'the certificate ends too early'
runuser -u nobody -- cat /etc/intercord-id/public/{cert.pem,signing-public-key} >/dev/null || fail 'the web server cannot read the public files'
if runuser -u nobody -- ls /etc/intercord-id/keys >/dev/null 2>&1; then fail 'another user sees the keys'; fi
# The keys are saved, but the public files cannot be: say exactly that.
mv /etc/intercord-id/public "$work/public"
touch /etc/intercord-id/public
refused 'BUT the files' "${tool[@]}" update-settings "$work/settings.json"
grep -F 'Public signing key: ' "$work/refused" >/dev/null || fail 'the public key was not printed'
rm /etc/intercord-id/public
"${tool[@]}" update-settings "$work/settings.json" >/dev/null
[[ $(stat -c '%a %U' /etc/intercord-id/keys) == '500 intercord-id' ]] || fail 'the folder is not private'
[[ $(stat -c '%a %U' /etc/intercord-id/keys/* | sort -u) == '400 intercord-id' ]] || fail 'a key is not private'
[[ $(wc -c </etc/intercord-id/public/signing-public-key) == 32 ]] || fail 'no public key'
# Look for each secret as it is, as hex and as base64.
leaks() {
    for name in signing-key member-key session-key; do
        for text in "$(xxd -p -c 64 "/etc/intercord-id/keys/$name")" "$(base64 -w 0 "/etc/intercord-id/keys/$name" | tr -d =)" \
            "$(base64 -w 0 "/etc/intercord-id/keys/$name" | tr '+/' '-_' | tr -d =)"; do
            if grep -qF -- "$text" "$1"; then return 0; fi
        done
    done
    grep -qE -- 'PRIVATE KEY|unit-test-|state=|code=' "$1"
}
xxd -p -c 64 /etc/intercord-id/keys/member-key >"$work/planted"
leaks "$work/planted" || fail 'the search finds nothing'
if leaks "$work/said"; then fail 'a secret was printed'; fi
hashes >"$work/keys"
refused 'already exists' "${tool[@]}" create-keys "$work/settings.json"
hashes | cmp - "$work/keys" || fail 'a second run changed the keys'

echo '== start'
# Only the way to Discord is replaced. It also makes one real request first, so
# that a sandbox without DNS or outgoing TLS fails here.
stand_in() {
    local modules=/opt/intercord-id/current/node_modules
    [[ ! -e $modules/oauth4webapi-real ]] || return 0
    mv "$modules/oauth4webapi" "$modules/oauth4webapi-real"
    mkdir "$modules/oauth4webapi"
    echo '{"type":"module","exports":"./index.js"}' >"$modules/oauth4webapi/package.json"
    cat >"$modules/oauth4webapi/index.js" <<'JS'
export * from "oauth4webapi-real";
const real = globalThis.fetch;
const peer = "http://127.0.0.1:9180";
let outside;
globalThis.fetch = async (url, init) => {
    try {
        outside ??= real("https://github.com/", { method: "HEAD" });
        if (!(await outside).ok) throw new Error("no way out");
        const answer = await real(peer + new URL(url).pathname, init);
        const { status } = answer, headers = { "content-type": "application/json" };
        // The service refuses an answer from another address.
        return Object.defineProperty(new Response(await answer.text(), { status, headers }), "url", { value: url });
    } catch (error) {
        // The service hides every reason, so tell the test.
        if (!init.signal?.aborted) await real(peer + "/problem/" + encodeURIComponent(error.cause?.code ?? error.message));
        throw error;
    }
};
JS
}
stand_in
systemctl start intercord-id
opens || fail 'the service does not answer'
pid=$(show MainPID)
[[ $(ps -o user:20= -p "$pid" | tr -d ' ') == intercord-id ]] || fail 'wrong user'
[[ $(tr '\0' ' ' <"/proc/$pid/environ") == '' ]] || fail 'the environment is not empty'
[[ $(readlink "/proc/$pid/exe") == "$(readlink -f /opt/intercord-id/current)/node" ]] || fail 'another program runs'
systemctl enable intercord-id 2>/dev/null
[[ $(systemctl is-enabled intercord-id) == enabled ]] || fail 'it cannot be enabled'
systemctl disable intercord-id 2>/dev/null
for setting in StartLimitIntervalUSec=0 RestartUSec=5s TimeoutStopUSec=15s MemoryMax=268435456 MemorySwapMax=0 LimitCORE=1; do
    [[ $(show "${setting%%=*}") == "${setting#*=}" ]] || fail "not in force: $setting"
done

echo '== nobody else can take its place'
answers() { # USER GROUP: whether this user reaches the service
    setpriv --reuid="$1" --regid="$2" --clear-groups curl -fsS --max-time 5 -o /dev/null --unix-socket $socket \
        --cacert /etc/intercord-id/public/cert.pem "$issuer/pair" 2>/dev/null
}
[[ $(stat -c '%a %U %G' /run/intercord-id $socket) == $'750 intercord-id intercord-id\n660 intercord-id intercord-id' ]] || fail 'wrong rights'
# The web server is in the group.
answers nobody intercord-id || fail 'the web server cannot reach it'
if answers nobody nogroup; then fail 'another user reaches it'; fi
if setpriv --reuid=nobody --regid=intercord-id --clear-groups touch /run/intercord-id/x 2>/dev/null; then fail 'the web server can put something in its folder'; fi
[[ -z $(ss -Hltnup | grep "pid=$pid,") ]] || fail 'it listens on a port'
systemctl stop intercord-id
[[ ! -e /run/intercord-id ]] || fail 'the folder is left'
if runuser -u nobody -- mkdir /run/intercord-id 2>/dev/null; then fail 'another user can take its folder'; fi
systemctl start intercord-id
opens || fail 'no answer after a stop'
[[ $(show RestrictAddressFamilies | tr ' ' '\n' | sort | xargs) == 'AF_INET AF_INET6 AF_NETLINK AF_UNIX' ]] || fail 'it may use other kinds of connections'
calls=" $(show SystemCallFilter) "
for call in io_uring_setup mount ptrace reboot; do [[ $calls != *" $call "* ]] || fail "it may use $call"; done
[[ $calls == *' socket '* ]] || fail 'cannot read the system calls'
systemd-analyze security --no-pager --threshold=20 intercord-id >/dev/null || fail 'the sandbox is weaker than it was'

echo '== the sandbox'
# Everything works for this user without the unit, or the attempt proves nothing.
mkdir -p /home/probe /opt/intercord-id/probe-folder
chown intercord-id /opt/intercord-id/probe-folder
install -m 644 "$here/probe.mjs" /opt/intercord-id/probe.mjs
ip address add 169.254.7.7/32 dev lo
"$node" -e 'require("net").createServer().listen(4445, "169.254.7.7")' &
listener=$!
systemctl stop intercord-id
install -d -o intercord-id /run/intercord-id
runuser -u intercord-id -- env -i /opt/intercord-id/current/node /opt/intercord-id/probe.mjs 2>&1 | sed 's/^probe //' >"$work/outside"
rm -r /run/intercord-id
drop_in=/etc/systemd/system/intercord-id.service.d
mkdir "$drop_in"
printf '[Service]\nExecStart=\nExecStart=/usr/bin/env -i /opt/intercord-id/current/node /opt/intercord-id/probe.mjs\n' >"$drop_in/probe.conf"
systemctl daemon-reload
systemctl start intercord-id
probed() { journalctl --no-pager -o cat _SYSTEMD_UNIT=intercord-id.service | sed -n 's/^probe //p' | grep .; }
settle probed || fail 'the probe did not run'
probed >"$work/inside"
"$node" -e '
    const [outside, inside] = ["outside", "inside"].map(name => JSON.parse(require("fs").readFileSync(process.argv[1] + "/" + name)));
    console.log("outside", JSON.stringify(outside), "\ninside", JSON.stringify(inside));
    const assert = require("assert/strict");
    assert.equal(outside.works.length, 12);
    const unfiltered = process.argv[2] === "none" ? [] : ["reach a link-local address"];
    assert.deepEqual(inside, { works: [...unfiltered, "listen on its socket"], NoNewPrivs: "1", Seccomp: "2", CapBnd: "0000000000000000", dump: 0, environment: 0 });
' "$work" "$container" || fail 'the sandbox lets it do more'
kill "$listener"
rm -r "${drop_in:?}" /opt/intercord-id/probe.mjs /opt/intercord-id/probe-folder
systemctl daemon-reload

if [[ $container == none ]]; then
echo '== a crash leaves no key and no token on the disk'
# Take the dump as apport and systemd-coredump do, through a pipe.
printf '#!/bin/sh\ncat >%s/core\nmv %s/core %s/core-done\n' "$work" "$work" "$work" >"$work/save-core"
chmod 755 "$work/save-core"
pattern=$(cat /proc/sys/kernel/core_pattern)
crash_signed_in() {
    systemctl start intercord-id
    "$node" "$here/people.mjs" $socket 1200 >"$work/crash" 2>&1 &
    local people=$!
    settle grep -x signed-in "$work/crash" || fail "no sign-in: $(cat "$work/crash")"
    echo "|$work/save-core" >/proc/sys/kernel/core_pattern
    kill -ABRT "$(show MainPID)"
    settle test -s "$work/core-done" || true
    echo "$pattern" >/proc/sys/kernel/core_pattern
    kill "$people"
}
crash_signed_in
[[ ! -e $work/core && ! -e $work/core-done ]] || fail 'a crash writes a dump to disk'
# With the usual settings the same crash writes the secrets down.
mkdir "$drop_in"
printf '[Service]\nLimitCORE=0\nCoredumpFilter=default\n' >"$drop_in/dump.conf"
systemctl daemon-reload
systemctl stop intercord-id
crash_signed_in
[[ -s $work/core-done ]] || fail 'there is no dump with other settings either'
found=$("$node" -e '
        const fs = require("fs"), core = fs.readFileSync(process.argv[1]);
        const secrets = ["signing-key", "member-key", "session-key"].map(name => [name, fs.readFileSync("/etc/intercord-id/keys/" + name)]);
        console.log([...secrets, ["token", "unit-test-access"]].filter(([, value]) => core.includes(value)).map(([name]) => name).join());
    ' "$work/core-done")
[[ $found == *member-key* ]] || fail 'no secret in the dump with other settings either'
rm -r "${drop_in:?}"
systemctl daemon-reload
fi
systemctl restart intercord-id
opens || fail 'no answer'
pid=$(show MainPID)

echo '== it comes back after a crash'
kill -KILL "$pid"
changed() { [[ $(show MainPID) != "$pid" && $(show ActiveState) == active ]]; }
settle changed || fail 'no restart'
opens || fail 'no answer after a crash'

echo '== a stop waits for a running revocation'
# stop_during NAME DELAY: sign in, stop while Discord has not answered yet.
stop_during() {
    systemctl start intercord-id
    "$node" "$here/people.mjs" $socket "$2" >"$work/$1" &
    local people=$! began
    settle grep -qx revoking "$work/$1" || fail "$1: no revocation, but: $(tr '\n' ' ' <"$work/$1")"
    settle grep -qx signed-in "$work/$1" || fail "$1: no sign-in"
    began=$(date +%s%N)
    systemctl stop intercord-id
    took=$((($(date +%s%N) - began) / 1000000))
    result=$(show Result)
    sleep 0.5
    kill "$people"
    wait "$people" 2>/dev/null || true
    echo "$1: stopped after $took ms, $result, Discord saw: $(tr '\n' ' ' <"$work/$1")"
}
stop_during slow 1200
if [[ $result != success ]] || ! grep -qx revoked "$work/slow"; then fail 'the revocation was cut off'; fi
stop_during silent never
if [[ $result != success ]] || ((took < 1500 || took > 6000)); then fail 'it did not stop by itself'; fi
# The same with a limit below the program's own two seconds, to show that the
# checks above notice it.
mkdir -p /etc/systemd/system/intercord-id.service.d
printf '[Service]\nTimeoutStopSec=300ms\n' >/etc/systemd/system/intercord-id.service.d/short.conf
systemctl daemon-reload
stop_during short 1200
if [[ $result != timeout ]] || ! grep -qx cut "$work/short"; then fail 'a short limit was not noticed'; fi
rm -r /etc/systemd/system/intercord-id.service.d
systemctl daemon-reload
systemctl reset-failed intercord-id

echo '== other settings, same keys'
systemctl start intercord-id
sed 's/Retro Games/Retro and Friends/' "$work/settings.json" >"$work/other.json"
"${tool[@]}" update-settings "$work/other.json" >/dev/null
grep -q 'Retro and Friends' /etc/intercord-id/keys/identity.json || fail 'the settings were not saved'
hashes | cmp - "$work/keys" || fail 'new settings changed the keys'
systemctl restart intercord-id
opens || fail 'no answer with other settings'
sha256sum /etc/intercord-id/keys/identity.json >"$work/identity"
sed 's/host.unregisteredzone/UPPER.unregisteredzone/' "$work/settings.json" >"$work/bad.json"
refused 'Settings rejected: entry 1' "${tool[@]}" update-settings "$work/bad.json"
sed 's/"issuer"/"port": 80, "issuer"/' "$work/settings.json" >"$work/bad.json"
refused 'exactly these fields' "${tool[@]}" update-settings "$work/bad.json"
sed "s#$issuer#https://other.unregisteredzone#" "$work/settings.json" >"$work/bad.json"
refused 'issuer cannot change' "${tool[@]}" update-settings "$work/bad.json"
sha256sum --quiet --check "$work/identity" || fail 'a refused run changed the settings'

echo '== update and go back'
# Installed while stopped, started by hand and crashed once. It works, so the
# next version must not take its place.
systemctl stop intercord-id
"${tool[@]}" install "$node"
started=$(readlink /opt/intercord-id/current)
systemctl start intercord-id
opens || fail 'no answer after a start by hand'
pid=$(show MainPID)
kill -KILL "$pid"
settle changed || fail 'no restart'
[[ $(show NRestarts) == 1 ]] || fail 'it did not crash once'
sleep 31
"${tool[@]}" install "$node"
[[ $(readlink /opt/intercord-id/previous) == "$started" && -x /opt/intercord-id/$started/node ]] || fail 'a version that works was deleted'
before=$(readlink /opt/intercord-id/current)
"${tool[@]}" install "$node"
after=$(readlink /opt/intercord-id/current)
[[ $before != "$after" ]] || fail 'no new version'
runs_current() { [[ $(readlink "/proc/$(show MainPID)/exe") == "$(readlink -f /opt/intercord-id/current)/node" ]]; }
runs_current || fail 'the old version still runs after an update'
opens || fail 'no answer after an update'
"${tool[@]}" rollback
[[ $(readlink /opt/intercord-id/current) == "$before" ]] || fail 'not the version before'
runs_current || fail 'the other version still runs after going back'
opens || fail 'no answer after going back'
# Two versions that cannot start, one because of its unit. Going back restores
# the last good one with its unit.
cp -a "$root" "$work/broken"
echo 'process.exit(1);' >"$work/broken/services/identity/src/startIdentity.mjs"
refused 'does not work' "$work/broken/deploy/identity/intercord-id.sh" install "$node"
cp -a "$root" "$work/bad-unit"
sed -i 's#^ExecStart=.*#ExecStart=/nowhere#' "$work/bad-unit/deploy/intercord-id.service"
refused 'does not work' "$work/bad-unit/deploy/identity/intercord-id.sh" install "$node"
"${tool[@]}" rollback
[[ $(readlink /opt/intercord-id/current) == "$before" ]] || fail 'not the last good version'
runs_current || fail 'going back did not start the good version'
opens || fail 'going back did not repair it'
hashes | cmp - "$work/keys" || fail 'an update changed the keys'

echo '== the journal'
# What the service wrote, without the probe and the program that does not exist.
# Totals are all it may say.
journalctl --no-pager -o cat _SYSTEMD_UNIT=intercord-id.service |
    grep -v '^probe \|/nowhere' >"$work/journal"
if grep -vE '^intercord-id: Discord token revocations since start: [0-9]+ failed, [0-9]+ unknown, [0-9]+ succeeded$|^-- ' \
    "$work/journal"; then fail 'the service wrote something else'; fi
grep -q 'revocations since start' "$work/journal" || fail 'no totals to look at'

echo '== remove, then delete'
refused 'Run intercord-id.sh remove first' "${tool[@]}" delete-keys "$issuer"
"${tool[@]}" remove
[[ ! -e /opt/intercord-id && ! -e /etc/systemd/system/intercord-id.service ]] || fail 'something is still installed'
hashes | cmp - "$work/keys" || fail 'remove changed the keys'
refused 'another issuer' "${tool[@]}" delete-keys https://other.unregisteredzone
refused 'another issuer' "${tool[@]}" delete-keys "${issuer%?}"
refused 'Usage' "${tool[@]}" delete-keys
hashes | cmp - "$work/keys" || fail 'a refused delete changed the keys'
(umask 077; tar -C /etc -cf "$work/keys.tar" intercord-id)
"${tool[@]}" delete-keys "$issuer"
useradd --system --no-create-home taken-meanwhile
"${tool[@]}" install "$node" >/dev/null
tar -C /etc -xpf "$work/keys.tar"
chown -R intercord-id:intercord-id /etc/intercord-id/keys
systemctl start intercord-id
opens || fail 'no answer after restoring the keys'
hashes | cmp - "$work/keys" || fail 'the restored keys are not the same'
mkdir -p /etc/systemd/system/intercord-id.service.d
# Even when its unit file is gone, a running service stops.
rm /etc/systemd/system/intercord-id.service
"${tool[@]}" remove
[[ -z $(pgrep -u intercord-id) ]] || fail 'it still runs'
"${tool[@]}" delete-keys "$issuer"
[[ -z $(find /etc /opt /var/lib /run -name '*intercord-id*' 2>/dev/null) ]] || fail 'something is left'
if getent passwd intercord-id >/dev/null; then fail 'the user is left'; fi
rm -rf -- "${work:?}"
echo 'All checks passed.'
