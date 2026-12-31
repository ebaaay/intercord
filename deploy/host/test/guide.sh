#!/usr/bin/env bash
# Runs every command of docs/backup-and-restore.md as it is written there. It
# changes the system, so it only runs on a disposable hosted runner, after
# units.sh has removed everything again. Needs mongosh and an SSH server.
#   sudo deploy/host/test/guide.sh BUILD MONGOD NODE
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

build=${1:?usage: guide.sh BUILD MONGOD NODE}
mongod=${2:?usage: guide.sh BUILD MONGOD NODE}
node=${3:?usage: guide.sh BUILD MONGOD NODE}
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../../..")
work=$(mktemp -d)
# The reason comes once more after the long report.
failed=
set -E
trap 'failed="line $LINENO: $BASH_COMMAND"' ERR
trap 'status=$?; if ((status)); then cat "$work/said" || true; systemctl --no-pager -l status intercord-db intercord-host | cut -c1-300 || true; echo "FAILED: $failed" >&2; fi; exit $status' EXIT
fail() { failed=$*; echo "FAILED: $*" >&2; exit 1; }
host=/home/you/intercord/deploy/host/intercord-host.sh
data=/var/lib/intercord-host
saved=/var/backups/intercord-host
person() { "$node" "$root/deploy/host/test/people.mjs" "$work/id-key" /etc/intercord-host/host.env "$work/person" "$@"; }
said() { grep -F -- "$1" "$work/said" >/dev/null || fail "it does not say: $1"; }
BACKUP='' CODE=''
# The block with these commands, found by its first words, as this user.
guide() { # USER FIRST-WORDS
    local block
    block=$(FIRST=$2 python3 - "$root/docs/backup-and-restore.md" <<'PY'
import os, re, sys, textwrap
blocks = re.findall(r"^( *)```sh\n(.*?)^ *```$", open(sys.argv[1]).read(), re.M | re.S)
found = [text for text in (textwrap.dedent(body) for _, body in blocks) if text.startswith(os.environ["FIRST"])]
assert len(found) == 1, found
print(found[0], end="")
PY
    ) || fail "no single block: $2"
    printf '%s\n' "${2//$'\n'/ }" >>"$work/used"
    block=${block//BACKUP/$BACKUP}
    block=${block//CODE/$CODE}
    echo "== $block"
    # Like somebody who goes on only if each command succeeds.
    (cd /home/you/intercord && runuser -u "$1" -- env "HOME=$(getent passwd "$1" | cut -d: -f6)" "PATH=$PATH" bash -ec "$block") >"$work/said" 2>&1
}

# The places that the guide names, on one machine that plays all of them.
useradd --create-home --shell /bin/bash you
cp -r "$build" /home/you/intercord-build
mkdir -p /home/you/intercord /root/programs/mongodb-linux-x86_64-debian12-8.0.40/bin /path/to /root/.ssh
cp -r "$root/deploy" /home/you/intercord/
cp "$mongod" /root/programs/mongodb-linux-x86_64-debian12-8.0.40/bin/mongod
openssl genpkey -algorithm ed25519 -out "$work/id-key"
openssl pkey -in "$work/id-key" -pubout -outform DER | tail -c 32 >/path/to/signing-public-key
chmod 755 /home/you
runuser -u you -- sh -c 'mkdir -m 700 ~/.ssh && ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519 && chmod 600 ~/.ssh/id_ed25519 && echo "StrictHostKeyChecking accept-new" >~/.ssh/config'
cat /home/you/.ssh/id_ed25519.pub >>/root/.ssh/authorized_keys
chmod 700 /root /root/.ssh
chmod 600 /root/.ssh/authorized_keys
echo '127.0.0.1 community.example' >>/etc/hosts
systemctl start ssh

echo '== a community in use'
"$host" install /home/you/intercord-build "$mongod" >/dev/null
"$host" setup https://community.example https://id.example /path/to/signing-public-key community >/dev/null
script -qec "'$host' mongo --init --name 'Retro Games' --join open" /dev/null | tr -d '\r' >"$work/said"
code=$(sed -nE 's/^    ([A-Za-z0-9_-]{43})$/\1/p' "$work/said")
rm "$work/said"
systemctl start intercord-host
answers() { curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -o /dev/null --unix-socket /run/intercord-gateway/web.sock http://localhost/health 2>/dev/null; }
answers || fail 'the host does not answer'
person join "$code"
person post 'before the backup'
[[ $(person upload) == '200 after the file' ]] || fail 'no upload'
guide root 'deploy/host/intercord-host.sh backup'
said 'No problems found.'
BACKUP=$(sed -n 's/^Saved \(.*\)\.$/\1/p' "$work/said")
[[ $BACKUP == $saved/intercord-* && $(stat -c '%a %U' "$saved" "$BACKUP" | sort -u) == '700 intercord-host' ]] || fail 'the backup is open'
guide you 'mkdir -p -m 700 ~/backups'
guide you '~/intercord-build/intercord-mongo --check-backup'
said 'No problems found.'
person post 'after the backup'
community=$(grep COMMUNITY_ID /etc/intercord-host/host.env)
old_key=$(sha256sum </etc/intercord-host/member-key)

echo '== the same machine'
if "$host" set-aside >"$work/said" 2>&1; then fail 'a running host was set aside'; fi
said 'Stop the host first'
answers || fail 'a refused command stopped the host'
# The data on a disk of its own. This one shows the same folder.
systemctl stop intercord-host
mount --bind $data $data
if "$host" set-aside >"$work/said" 2>&1; then fail 'a disk was moved'; fi
# The database may have opened a file through it meanwhile.
umount -l $data
said 'is a disk of its own and cannot be moved'
systemctl is-active --quiet intercord-db || fail 'a refused command stopped the database'
systemctl start intercord-host
answers || fail 'the host does not start again'
guide root 'systemctl stop intercord-host'
said 'The database is empty.'
guide root 'deploy/host/intercord-host.sh mongo --restore BACKUP
deploy/host/intercord-host.sh mongo --check'
said 'Restored the community as it was at'
guide root 'systemctl enable --now intercord-db intercord-host'
person resume
person read 'before the backup'
if person read 'after the backup' 2>/dev/null; then fail 'a message from after the backup'; fi
[[ $(sha256sum </etc/intercord-host/member-key) == "$old_key" ]] || fail 'set-aside changed a key'
[[ $(find /var/lib -maxdepth 1 -name 'intercord-host.old-*' | wc -l) == 1 ]] || fail 'the old data is not there'

echo '== a restore that stops'
systemctl stop intercord-host
"$host" set-aside >/dev/null
# No room for the files.
runuser -u intercord-host -- mkdir -m 700 $data/objects
mount -t tmpfs -o "size=1m,mode=700,uid=$(id -u intercord-host),gid=$(id -g intercord-host)" tmpfs $data/objects
if "$host" mongo --restore "$BACKUP" >"$work/said" 2>&1; then fail 'it needs no room'; fi
said 'The restore stopped: an attachment file could not be written'
umount $data/objects
if "$host" mongo --check >"$work/said" 2>&1; then fail 'half a community is open'; fi
said 'A restore of this community has not finished'
sleep 1
guide root 'deploy/host/intercord-host.sh set-aside
deploy/host/intercord-host.sh mongo --restore BACKUP'
"$host" mongo --verify
# On an empty disk, which stays where it is.
systemctl stop intercord-db
mv $data $data.kept
# A link to it could hide what it holds.
ln -s $data.kept $data
if "$host" set-aside >"$work/said" 2>&1; then fail 'a link was set aside'; fi
said 'is a link'
rm $data
mkdir $data
mount -t tmpfs -o size=1g tmpfs $data
"$host" set-aside >"$work/said" 2>&1 || fail 'an empty disk is not enough'
"$host" mongo --restore "$BACKUP" >"$work/said" 2>&1 || fail 'no restore on an empty disk'
systemctl stop intercord-db
umount $data
rmdir $data
mv $data.kept $data
systemctl start intercord-db
for _ in {1..30}; do if "$host" mongo --check >/dev/null 2>&1; then break; fi; sleep 1; done

echo '== a backup with problems'
rm $data/objects/*
if "$host" backup >"$work/said" 2>&1; then fail 'the missing file was not noticed'; fi
said 'PROBLEM attachments: files that are missing: 1'
whole=$BACKUP BACKUP=$(sed -n 's/^Saved \(.*\)\.$/\1/p' "$work/said")
sleep 1
if guide root 'deploy/host/intercord-host.sh set-aside
deploy/host/intercord-host.sh mongo --restore BACKUP'; then fail 'restored without a word'; fi
CODE=$(sed -n 's/^ *--accept-problems //p' "$work/said")
guide root 'deploy/host/intercord-host.sh mongo --restore BACKUP --accept-problems CODE'
"$host" mongo --check >/dev/null
if "$host" mongo --verify >"$work/said" 2>&1; then fail 'the problem is gone'; fi
[[ $(grep PROBLEM "$work/said") == 'PROBLEM attachments: files that are missing: 1' ]] || fail 'other problems'
systemctl start intercord-host
answers || fail 'the host does not answer with a missing file'
person resume
person read 'before the backup'
person post 'with a missing file'
BACKUP=$whole

echo '== a new machine'
"$host" remove >/dev/null
"$host" delete-data https://community.example >"$work/said"
said "Its backups are still in $saved."
[[ -z $(find /etc /opt /var/lib -name '*intercord-host*') ]] || fail 'something of the old machine is left'
rm -r $saved
guide root 'deploy/host/intercord-host.sh install /home/you/'
guide you 'scp -r ~/backups/intercord-*'
guide root 'chown -R intercord-host:intercord-host'
[[ $(grep COMMUNITY_ID /etc/intercord-host/host.env) == "$community" ]] || fail 'another ID'
[[ $(sha256sum </etc/intercord-host/member-key) != "$old_key" ]] || fail 'the key came back from nowhere'
guide root 'deploy/host/intercord-host.sh mongo --restore BACKUP
deploy/host/intercord-host.sh mongo --check'
guide root 'systemctl enable --now intercord-db intercord-host'
person resume
person read 'before the backup'
person post 'on the new machine'
"$host" mongo --verify

blocks=$(grep -c '```sh$' "$root/docs/backup-and-restore.md")
[[ $(sort -u "$work/used" | grep -c .) -ge $blocks ]] || fail 'a block of the guide was not run'
"$host" remove >/dev/null
"$host" delete-data https://community.example >/dev/null
rm -rf -- "$saved" "${work:?}"
echo 'Every command of the guide worked.'
