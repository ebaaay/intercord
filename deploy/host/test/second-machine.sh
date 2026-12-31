#!/usr/bin/env bash
# The acceptance check of backups: a community that is used on one machine, saved,
# and restored on another one that has nothing but the backup. Every step of an
# operator is a command block of docs/self-hosting.md or docs/backup-and-restore.md.
# It installs services, so it only runs on a disposable hosted runner, in a clean
# Debian 13. .github/workflows/restore-second-machine.yml starts it on two runners.
#   second-machine.sh first FOLDER     leaves the backup and records there
#   second-machine.sh second FOLDER    finds the backup there and leaves records
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || $EUID != 0 ]]; then
    echo 'Run this as root on a hosted runner. It installs services.' >&2
    exit 1
fi

machine=${1:?usage: second-machine.sh first|second FOLDER}
folder=${2:?usage: second-machine.sh first|second FOLDER}
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../../..")
work=$(mktemp -d)
failed=
set -E
trap 'failed="line $LINENO: $BASH_COMMAND"' ERR
trap 'status=$?; if ((status)); then tail -n 60 "$work/said" || true; journalctl --no-pager -n 40 -u intercord-db -u intercord-host | cut -c1-300 || true; echo "FAILED: $failed" >&2; fi; exit $status' EXIT
fail() { failed=$*; echo "FAILED: $*" >&2; exit 1; }
here=/root
# shellcheck source=guide-lib.sh
. "$root/deploy/host/test/guide-lib.sh"
hosting() { block self-hosting.md "$@"; }
stage() { echo "=== $(date -u +%T) $*"; }
members() { /root/programs/node-v24.24.0-linux-x64/bin/node "$root/deploy/host/test/second-machine.mjs" "$@"; }

stage "$machine machine: $(. /etc/os-release; echo "$PRETTY_NAME"), $(nproc) cores"
old=$(find /etc /opt /run /var/lib /var/backups -iname '*intercord*' 2>/dev/null || true)
[[ -z $old ]] || fail "this machine is not new: $old"
export DEBIAN_FRONTEND=noninteractive
echo 'APT::Get::Assume-Yes "true";' >/etc/apt/apt.conf.d/99yes
hosting root 'apt update'
apt-get install -qq --no-install-recommends openssh-server >/dev/null
hosting root 'mkdir -p /root/programs'
here=/root/programs
hosting root 'sha256sum --ignore-missing'
hosting root 'tar --no-same-owner'
add_you

stage 'build as a normal user'
# This checkout in place of the published one.
git config --system safe.directory '*'
git config --system "url.file://$root/.insteadOf" https://github.com/ebaaay/intercord.git
here=/home/you
hosting you 'git clone https://github.com/ebaaay/intercord.git
cd intercord
rustup'
here=/home/you/intercord
[[ $(git -C "$here" rev-parse HEAD) == "$(git -C "$root" rev-parse HEAD)" ]] || fail 'another version was built'
members key /path/to/signing-public-key
host=$here/deploy/host/intercord-host.sh

if [[ $machine == first ]]; then
    stage 'install, and create a community'
    hosting root 'deploy/host/intercord-host.sh install'
    # The next block needs a terminal and shows the owner invite.
    script -qec "cd $here && deploy/host/intercord-host.sh mongo --init --name 'Retro Games' --join open" /dev/null | tr -d '\r' >"$work/said"
    code=$(sed -nE 's/^    ([A-Za-z0-9_-]{43})$/\1/p' "$work/said")
    systemctl enable --now intercord-db intercord-host 2>/dev/null
    answers || fail 'the host does not answer'
    stage 'the members use it'
    members use "$code" "$folder/clients.json"
    members record "$folder/seen.json"
    "$host" mongo --verify | tee "$folder/verify"
    stage 'save and copy'
    guide root 'deploy/host/intercord-host.sh backup'
    said 'No problems found.'
    BACKUP=$(sed -n 's/^Saved \(.*\)\.$/\1/p' "$work/said")
    guide you 'mkdir -p -m 700 ~/backups'
    guide you '~/intercord-build/intercord-mongo --check-backup'
    said 'No problems found.'
    members after "$folder/clients.json"
    systemctl disable --now intercord-host intercord-db 2>/dev/null
    tar -C /home/you/backups -cf "$folder/backup.tar" .
    stage "done, $(du -sh /home/you/backups | cut -f1) of backup"
    exit
fi

# This user plays the machine that keeps the copy.
runuser -u you -- mkdir -m 700 /home/you/backups
runuser -u you -- tar -C /home/you/backups -xf - <"$folder/backup.tar"
BACKUP=/var/backups/intercord-host/$(basename /home/you/backups/intercord-*)
stage "restore $BACKUP"
guide root 'deploy/host/intercord-host.sh install /home/you/'
guide you 'scp -r ~/backups/intercord-*'
guide root 'chown -R intercord-host:intercord-host'
guide root 'deploy/host/intercord-host.sh mongo --restore BACKUP
deploy/host/intercord-host.sh mongo --check'
said 'Restored the community as it was at'
"$host" mongo --verify | tee "$folder/verify"
# Not every row shows in what the members see, so all stored rows count too.
# Spent sign-in proofs expire.
"$host" backup >"$work/said"
again=$(sed -n 's/^Saved \(.*\)\.$/\1/p' "$work/said")
[[ -s $again/rows/message_mentions.bson ]] || fail 'no mention was saved'
diff -r -x manifest.json -x manifest.sha256 -x proofs.bson "$BACKUP" "$again" || fail 'other rows are stored'
echo "A new backup has the same $(find "$again/rows" "$again/files" -type f | wc -l) files, apart from proofs.bson."
rm -r "$again"
guide root 'systemctl enable --now intercord-db intercord-host'
stage 'the members come back'
members record "$folder/seen.json"

# Now damage it on purpose, once in each way that the comparison must notice.
data=/var/lib/intercord-host
fresh() { # a copy of the restored data, each time
    systemctl stop intercord-host intercord-db
    if [[ -e $data.good ]]; then rm -rf -- "$data"; else mv $data $data.good; fi
    cp -a $data.good $data
    systemctl start intercord-db
    for _ in {1..60}; do if "$host" mongo --check >/dev/null 2>&1; then return; fi; sleep 1; done
    fail 'the database does not start'
}
plant() { # NAME SCRIPT
    stage "a planted mistake: $1"
    fresh
    mongosh --quiet --norc "$(</etc/intercord-host/mongo-uri)" --eval "$2" >"$work/said" 2>&1
    systemctl start intercord-host
    answers || fail 'the host does not answer'
    members record "$folder/fault-$1.json"
}
one='const one = (result, count = 1) => { if ((result.modifiedCount ?? result.deletedCount) !== count) throw new Error("Nothing planted"); };'
plant override "$one"'one(db.role_config.updateOne({}, { $pull: { "channels.$[c].overwrites": { type: "member" } } }, { arrayFilters: [{ "c.name": "notices" }] }))'
plant owner "$one"'const { member } = db.role_config.findOne().assignments[0]; one(db.ownership.updateOne({}, { $set: { member } }))'
plant messages "$one"'const [a, b] = ["Round 22", "Round 23"].map(content => db.messages.findOne({ content }));
    one(db.messages.updateOne({ _id: a._id }, { $set: { content: b.content } })); one(db.messages.updateOne({ _id: b._id }, { $set: { content: a.content } }))'
plant ban "$one"'one(db.bans.deleteOne({}))'

stage 'the community goes on'
fresh
systemctl start intercord-host
answers || fail 'the host does not answer'
members "continue" "$folder/clients.json"
"$host" mongo --verify
stage 'done'
