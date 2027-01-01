#!/usr/bin/env bash
# Install, set up, update, go back or remove one community host: MongoDB, the
# storage worker, the gateway, the thumbnail service and, if wanted, the link
# preview fetcher. Run as root. See README.md in this folder.
set -euo pipefail

here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
opt=/opt/intercord-host
etc=/etc/intercord-host
data=/var/lib/intercord-host
backups=/var/backups/intercord-host
units=(intercord-host.service intercord-db.service)
# The thumbnail service. intercord-host.service wants its socket, so it needs no
# command to start. Its unit names these two places: the first leads to the
# program of the current version, the second is the empty folder that it sees as "/".
# The daily backup is off until somebody turns it on. The timer goes first, so
# that nothing starts the service while it is removed.
# So are link previews, because the host contacts other sites for them.
extras=(intercord-media.socket intercord-media@.service intercord-unfurl.socket intercord-unfurl@.service intercord-backup.timer intercord-backup.service)
media_folder=/usr/local/lib/intercord
media_root=/var/lib/intercord-media
previews=intercord-unfurl.socket
preview_folder=/etc/intercord-unfurl
# shellcheck source=../lib/releases.sh
. "$here/../lib/releases.sh"

usage() {
    fail 'Usage: intercord-host.sh COMMAND
  install BUILD MONGOD              copy a finished build and a mongod, then switch to them
  setup ORIGIN ISSUER PUBLIC-KEY [SLUG] [OLD-SLUGS]
                                    make the keys, the settings and the database user, once
  setup-from BACKUP ISSUER PUBLIC-KEY [SLUG] [OLD-SLUGS]
                                    the same for the community of a backup, with new keys
  mongo ARGUMENTS                   run intercord-mongo with the settings of this host,
                                    such as: mongo --init --name "Retro Games" --join open
  backup                            save the community into /var/backups/intercord-host
  daily-backups on [KEEP [WHEN]]    do that every night and keep the newest 7, or KEEP.
                                    WHEN is a time for systemd, such as "Sun 05:00",
                                    at least six hours apart
  daily-backups off                 stop that, and keep what is there
  link-previews on DNS-SERVER       show a card below messages with a link. The host then
                                    contacts the linked sites, and each of them sees its
                                    address. DNS-SERVER is the IP address of a public one
  link-previews off                 stop that
  status                            say what runs, and when the last good backup was made
  set-aside                         move the data away and start an empty database
  rollback                          switch back to the last version that worked
  remove                            remove the programs and units, keep data, keys and settings
  delete-data ORIGIN                after remove: delete all of this community for good'
}
[[ $EUID == 0 ]] || fail 'Run this as root.'

state() { systemctl show -p "$2" --value "$1"; }
# Everything inside a folder of this user is done as this user. As root, a link
# that it put there could lead anywhere.
as_host() { setpriv --reuid=intercord-host --regid=intercord-host --clear-groups --no-new-privs "$@"; }

stopped() { [[ $(state intercord-host ActiveState) == inactive ]]; }
# /health also asks the worker, and the worker asks the database.
works() {
    curl -fsS -o /dev/null --max-time 5 --unix-socket /run/intercord-gateway/web.sock http://localhost/health 2>/dev/null
}
restart() {
    # The start of the host opens the socket again, with the new settings.
    systemctl stop intercord-media.socket 2>/dev/null || true
    systemctl stop intercord-host intercord-db
    systemctl reset-failed intercord-host intercord-db intercord-media.socket 2>/dev/null || true
    systemctl start intercord-db intercord-host || true
    for _ in {1..60}; do
        if works; then
            [[ ! -e $unit_folder/intercord-media.socket ]] || systemctl is-active --quiet intercord-media.socket ||
                echo 'The thumbnail service is off, so nobody can upload a picture for the community. See: systemctl status intercord-media.socket' >&2
            return
        fi
        sleep 1
    done
    return 1
}

install_release() {
    local build=$1 mongod=$2
    [[ -x $build/gateway/bin/intercord_host && -x $build/intercord-mongo && -x $build/intercord-media && -x $build/intercord-unfurl ]] || fail "$build is not a finished build. Run build.sh first."
    [[ $("$mongod" --version 2>/dev/null) == 'db version v8.0.'* ]] || fail 'MongoDB 8.0 is needed. Give the path of its mongod.'
    getent passwd intercord-host >/dev/null ||
        useradd --system --no-create-home --home-dir "$data" --shell /usr/sbin/nologin intercord-host
    # Only this group may use the thumbnail service and the link preview fetcher.
    groupadd --system --force intercord
    begin_release
    own_folder "$media_folder"
    own_folder "$media_root"
    cp -r "$build/gateway" "$staging/gateway"
    install -m 755 "$build/intercord-mongo" "$staging/intercord-mongo"
    install -m 755 "$build/intercord-media" "$build/intercord-unfurl" "$staging/"
    install -m 755 "$mongod" "$staging/mongod"
    chown -R root:root "$staging"
    chmod -R u=rwX,go=rX "$staging"
    ln -sfn "$opt/current/intercord-media" "$media_folder/intercord-media"
    ln -sfn "$opt/current/intercord-unfurl" "$media_folder/intercord-unfurl"
    finish_release "$here/.."
}

# A secret is made once. A repeated setup continues with the same one.
secret() { # NAME COMMAND...
    local folder
    [[ ! -e $etc/$1 ]] || return 0
    # Nobody else can enter this folder, so there is no moment to read it.
    folder=$(mktemp -d "$etc/.new-XXXXXX")
    "${@:2}" >"$folder/$1"
    chmod 400 "$folder/$1"
    chown intercord-host "$folder/$1"
    mv "$folder/$1" "$etc/$1"
    rmdir "$folder"
}
password() { printf %s "$(openssl rand -hex 32)"; }

socket=/run/intercord-host/mongodb-27018.sock
installed() { [[ -e $opt/current ]] || fail 'Run intercord-host.sh install first.'; }
find_mongosh() {
    mongosh=$(command -v mongosh) || fail 'mongosh is needed for this step only. Get it from mongodb.com.'
}
# Start a database without data and make its user, with the keys that are there.
new_database() {
    local tools
    # Only root can write to /var/lib, so this cannot be a link.
    install -d -o intercord-host -g intercord-host -m 700 "$data"
    systemctl start intercord-db || true
    for _ in {1..60}; do [[ ! -S $socket ]] || break; sleep 1; done
    [[ -S $socket ]] || fail 'The database did not start. See: journalctl -u intercord-db'
    # A copy, because this user may not reach the original, and a home for it.
    tools=$(mktemp -d)
    # shellcheck disable=SC2064 # The folder is known now.
    trap "rm -rf -- '${tools:?}'" EXIT
    chmod 711 "$tools"
    install -m 755 "$(readlink -f -- "$mongosh")" "$tools/mongosh"
    install -d -o intercord-host -m 700 "$tools/home"
    as_host env -i "HOME=$tools/home" "INTERCORD_SOCKET=$socket" INTERCORD_DB_PORT=27018 "INTERCORD_ETC=$etc" \
        "$tools/mongosh" --quiet --nodb --norc --eval "$(<"$here/db-setup.js")" >/dev/null ||
        fail 'The database user could not be made. Run the same command again.'
}

setup() {
    local origin=$1 issuer=$2 public=$3 slug=community old_slugs= address
    local LC_ALL=C old
    (( $# < 4 )) || slug=$4
    (( $# < 5 )) || old_slugs=$5
    installed
    [[ ! -e $etc/host.env ]] || fail "$etc is already set up. Nothing was changed."
    find_mongosh
    for address in "$origin" "$issuer"; do
        [[ $address =~ ^https://[a-z0-9.-]+$ ]] || fail "$address is not an address such as https://community.example."
    done
    [[ $origin != "$issuer" ]] || fail 'The community and the sign-in service need different addresses.'
    [[ $(wc -c <"$public") == 32 ]] || fail "$public is not the 32-byte public key of the sign-in service."
    [[ $slug =~ ^[a-z0-9-]{1,64}$ ]] ||
        fail 'The community slug must contain 1 to 64 lowercase ASCII letters, numbers or hyphens.'
    if [[ -n $old_slugs ]]; then
        local -a old_array=()
        [[ $old_slugs =~ ^[a-z0-9-]{1,64}(,[a-z0-9-]{1,64}){0,4}$ ]] ||
            fail 'Use up to 5 old community slugs separated by commas. Each must contain 1 to 64 lowercase ASCII letters, numbers or hyphens.'
        IFS=',' read -ra old_array <<<"$old_slugs"
        local -A old_seen=()
        for old in "${old_array[@]}"; do
            [[ $old != "$slug" && -z ${old_seen[$old]+seen} ]] ||
                fail 'Old community slugs must be distinct from the current slug and from each other.'
            old_seen[$old]=1
        done
    fi

    umask 022
    own_folder "$etc"
    lock "$etc"
    rm -rf -- /etc/intercord-host/.new-*
    install -m 444 "$public" "$etc/signing-public-key"
    [[ -e $etc/db.env ]] || printf 'INTERCORD_DB_PORT=27018\nINTERCORD_DB_CACHE_GB=0.25\n' >"$etc/db.env"
    secret db-keyfile password
    secret db-password password
    secret member-key openssl rand 32
    new_database
    secret mongo-uri printf %s "mongodb://intercord_app:$(<"$etc/db-password")@${socket//\//%2F}/intercord?authSource=intercord&replicaSet=intercord&directConnection=true"
    # Last, because this file marks a finished setup.
    printf 'INTERCORD_ORIGIN=%s\nINTERCORD_ID_ISSUER=%s\nINTERCORD_COMMUNITY_ID=%s\nINTERCORD_COMMUNITY_SLUG=%s\nINTERCORD_COMMUNITY_OLD_SLUGS=%s\n' \
        "$origin" "$issuer" "${community:-$(</proc/sys/kernel/random/uuid)}" "$slug" "$old_slugs" >"$etc/.host.env"
    mv "$etc/.host.env" "$etc/host.env"
    # Not a question: it would swallow the next line of pasted commands.
    echo "Recommended, once the community exists: ${0##*/} daily-backups on
It saves the community every night and keeps the newest 7 backups. Each one needs
the space for all files again. You can change or stop it at any time."
    if [[ -n $community ]]; then
        echo "Set up $etc. Now restore the community with: ${0##*/} mongo --restore"
    else
        echo "Set up $etc. Now create the community with: ${0##*/} mongo --init"
    fi
}

# The ID and the address come from the backup. --restore refuses any others.
community=
setup_from() {
    field() { sed -nE "s/^  \"$1\": \"([a-z0-9:/.-]+)\",\$/\1/p" "$2/manifest.json"; }
    [[ -f $1/manifest.json ]] || fail "$1 is not a backup."
    community=$(field community "$1")
    [[ $community =~ ^[a-z0-9-]+$ ]] || fail "$1 is not a backup."
    setup "$(field origin "$1")" "${@:2}"
}

backup_folder() {
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    install -d -o intercord-host -g intercord-host -m 700 "$backups"
}
backup() {
    backup_folder
    mongo --backup "$backups"
}

# What --backup made for this community, the newest first. The user of the host
# can write to the folder, so root does not read it with its own rights.
saved_backups() {
    local id
    id=$(sed -n 's/^INTERCORD_COMMUNITY_ID=//p' "$etc/host.env")
    { as_host find "$backups" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true; } |
        { grep -xE "$backups/intercord-$id-[0-9]{8}T[0-9]{9}Z" || true; } | sort -r
}
free_space() { df -Pm "$backups" | awk 'NR == 2 { print $4 }'; }
used_space() { as_host du -sm "$backups" | cut -f1; }

timer=intercord-backup.timer
timer_settings=$unit_folder/$timer.d/when.conf
stamp=/var/lib/systemd/timers/stamp-$timer
# backup.env is there as long as the daily backup is wanted. So it goes on after
# an older version without it, and after remove and install.
switched() {
    # The same for link previews.
    if [[ -e $etc/link-previews.env ]]; then
        if [[ -e $unit_folder/$previews ]]; then
            systemctl enable --now "$previews"
        else
            echo 'This version makes no link previews. They go on with the next version that does.' >&2
        fi
    fi
    [[ -e $etc/backup.env ]] || return 0
    if [[ -e $unit_folder/$timer ]]; then
        systemctl enable --now "$timer"
    else
        echo 'This version makes no daily backups. They go on with the next version that does.' >&2
    fi
}
# Everything that is running ends or has ended, and nothing unfinished stays. It
# would hold messages, and nobody would look for it.
end_backups() {
    local id
    [[ -e $etc/host.env && -d $backups ]] && getent passwd intercord-host >/dev/null || return 0
    # Otherwise it could not look whether one is running, and says so before it stops anything.
    (cd / && as_host test -w "$backups") ||
        fail "$backups is not writable for the user of the host. Nothing was removed. Give it back with: chown intercord-host:intercord-host $backups"
    systemctl stop "$timer" intercord-backup.service 2>/dev/null || true
    id=$(sed -n 's/^INTERCORD_COMMUNITY_ID=//p' "$etc/host.env")
    # shellcheck disable=SC2016 # For the inner shell. Only what --backup made goes.
    (cd / && as_host bash -c '
        exec 9>>"$1/.intercord-$2.lock"
        flock -n 9 || { echo "Waiting for a backup that is running."; flock -w 3600 9; } || exit 1
        shopt -s dotglob nullglob
        for partial in "$1/.partial-intercord-$2-"*; do
            [[ ${partial#"$1/.partial-intercord-$2-"} =~ ^[0-9]{8}T[0-9]{9}Z$ ]] || continue
            if [[ -d $partial && ! -L $partial ]] && ! grep -qF " $partial" /proc/self/mountinfo; then
                find "$partial" -xdev -regextype posix-extended -type f \
                    -regex ".*/(rows/[a-z_]+\.bson|files/[0-9a-f]{64}|manifest\.(json|sha256))" -delete 2>/dev/null
                rmdir "$partial"/{rows,files} "$partial" 2>/dev/null
            fi
            [[ ! -e $partial && ! -L $partial ]] || echo "This unfinished backup could not be removed: $partial" >&2
        done
        exit 0' - "$backups" "$id") || fail 'A backup is still running. Nothing was removed.'
}
# When a time for systemd comes, in seconds, without the changes of the clock in
# summer and winter.
elapses() {
    TZ=UTC systemd-analyze --iterations=50 calendar -- "$1" 2>/dev/null |
        sed -nE 's/^ *(Next elapse|Iteration #[0-9]+): (.* UTC)$/\2/p' | date -f - +%s | grep .
}
daily_backups_on() {
    local keep=${1-7} when=${2:-} times newest size all free
    installed
    [[ -e $unit_folder/$timer ]] || fail 'This version makes no daily backups. Install a newer one first.'
    [[ $keep =~ ^[1-9][0-9]{0,2}$|^1000$ ]] || fail 'KEEP is a number from 1 to 1000.'
    if [[ -n $when ]]; then
        [[ $when != *[$'\n%']* ]] && times=$(elapses "$when") ||
            fail "systemd does not know this time, or it never comes: $when. Examples: 03:30, or 'Sun 05:00'. See: man systemd.time"
        awk 'NR > 1 && $1 - last < 6 * 3600 { exit 1 } { last = $1 }' <<<"$times" ||
            fail "That is too often: $when. Leave at least six hours between two backups."
    fi
    backup_folder
    # The user of the host may not enter the folder that this was called from.
    cd /
    umask 022
    lock "$etc"
    rm -f -- "$timer_settings"
    if [[ -n $when ]]; then
        mkdir -p "$unit_folder/$timer.d"
        printf '[Timer]\nOnCalendar=\nOnCalendar=%s\nRandomizedDelaySec=0\n' "$when" >"$timer_settings"
    fi
    printf 'INTERCORD_BACKUP_KEEP=%s\n' "$keep" >"$etc/.backup.env"
    mv "$etc/.backup.env" "$etc/backup.env"
    systemctl daemon-reload
    systemctl enable "$timer"
    systemctl restart "$timer"
    # What the last one took, or all files if there is none.
    newest=$(saved_backups | sed -n 1p)
    size=$(as_host du -sm "${newest:-$data/objects}" 2>/dev/null | cut -f1) || true
    all=$((${size:-0} * (keep + 1)))
    free=$(($(free_space) + $(used_space)))
    echo "Daily backups are on. The next one: $(state "$timer" NextElapseUSecRealtime).
The newest $keep without problems stay in $backups. Older ones are deleted, but only
after a new one was made, read again and found to have all that they have.
Now that takes about $all MB, and it grows with the community. There is room for $free MB.
Without enough room no backup is made, so that the community can go on writing.
They do not survive this disk. Copy them to another machine too."
    (( all + 1024 < free )) || echo 'That may not fit. Keep fewer, or mount a larger disk there.' >&2
}
daily_backups_off() {
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    rm -f -- "$etc/backup.env" "$timer_settings"
    if [[ -e $unit_folder/$timer ]]; then systemctl disable --now "$timer"; fi
    systemctl daemon-reload
    rm -f -- "$stamp"
    echo "Daily backups are off. What is in $backups stays."
}

# The gateway reads its settings only when it starts.
apply_previews() {
    if stopped; then return; fi
    restart || fail 'The host does not answer. See: journalctl -u intercord-host'
}
# Good enough for a slip. The unit of the fetcher has the whole list.
public_address() {
    local part='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
    if [[ $1 =~ ^$part\.$part\.$part\.$part$ ]]; then
        [[ ! $1 =~ ^(0|10|127|169\.254|172\.(1[6-9]|2[0-9]|3[01])|192\.168|192\.0\.2|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])|22[4-9]|2[3-5][0-9])\. ]]
    else
        [[ $1 =~ ^[23][0-9a-f]{3}:[0-9a-f:]+$ && $1 != 2001:db8:* ]] && getent ahostsv6 "$1" >/dev/null
    fi
}
# There systemd cannot filter addresses, and starts a service without the filter.
unprivileged_container() {
    systemd-detect-virt --quiet --container && ! grep -q '4294967295$' /proc/self/uid_map
}

previews_on() {
    local server=$1
    installed
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    [[ -e $unit_folder/$previews ]] || fail 'This version makes no link previews. Install a newer one first.'
    # The fetcher cannot reach a private one, so every link would fail without a word.
    public_address "$server" ||
        fail "$server is not the IP address of a public DNS server."
    umask 022
    lock "$etc"
    own_folder "$preview_folder"
    printf 'nameserver %s\n' "$server" >"$preview_folder/.resolv.conf"
    mv "$preview_folder/.resolv.conf" "$preview_folder/resolv.conf"
    printf 'INTERCORD_UNFURL_SOCKET=/run/intercord-unfurl.sock\n' >"$etc/.link-previews.env"
    mv "$etc/.link-previews.env" "$etc/link-previews.env"
    systemctl enable --now "$previews"
    apply_previews
    echo "Link previews are on. This host now contacts every site that members link to, also in
private channels, and each of them sees the IP address of this host. $server learns
the names of these sites. Turn them off with: ${0##*/} link-previews off"
    if unprivileged_container; then
        echo "This is an unprivileged container. Here the sandbox of the link preview fetcher does
not close this host's own addresses or those of its network. Only the checks in the
program itself keep it away from them." >&2
    fi
}
previews_off() {
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    rm -f -- "$etc/link-previews.env"
    if [[ -e $unit_folder/$previews ]]; then systemctl disable --now "$previews"; fi
    apply_previews
    echo 'Link previews are off. This host contacts no linked site.'
}

# Exit code 1 if something needs a look, also for a script.
status() {
    local unit backup time='' last='' newest='' later=0 now trigger result good=1
    installed
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    cd /
    for unit in "${units[@]}"; do
        echo "$unit: $(state "$unit" ActiveState)"
        [[ $(state "$unit" ActiveState) == active ]] || good=
    done
    if works; then echo 'The community answers.'; else echo 'The community does not answer.'; good=; fi

    if [[ ! -e $etc/link-previews.env ]]; then
        echo 'Link previews are off.'
    elif systemctl is-active --quiet "$previews"; then
        echo 'Link previews are on. Linked sites see the address of this host.'
    else
        echo "Link previews are on, but $previews does not run."
        good=
    fi

    now=$(date -u +%Y%m%dT%H%M%S999Z)
    while read -r backup; do
        # Made while the clock was wrong. Nobody knows how old it is.
        if [[ ${backup##*-} > $now ]]; then
            later=$((later + 1))
            continue
        fi
        newest=${newest:-$backup}
        # shellcheck disable=SC2016 # For the inner shell.
        if as_host sh -c 'cd -- "$1" 2>/dev/null && sha256sum --status --check manifest.sha256 2>/dev/null &&
            grep -qx "  \"sound\": true," manifest.json' - "$backup"; then
            last=$backup
            break
        fi
    done < <(saved_backups)
    if [[ -n $last ]]; then
        time=$(sed -E 's/.*-(....)(..)(..)T(..)(..)(..)...Z$/\1-\2-\3 \4:\5:\6 UTC/' <<<"$last")
        echo "Last backup without problems: $time, $(( ($(date +%s) - $(date -d "$time" +%s)) / 3600 )) hours ago, $last"
        [[ $newest == "$last" ]] || { echo "A newer one has problems: $newest"; good=; }
    else
        echo 'There is no backup without problems.'
    fi
    ((later == 0)) || echo "Backups with a time in the future, which count for nothing here: $later"
    [[ ! -d $backups ]] || echo "Backups take $(used_space) MB. $(free_space) MB are free there."

    if ! systemctl is-enabled --quiet "$timer" 2>/dev/null || ! systemctl is-active --quiet "$timer"; then
        echo "Daily backups are off. Turn them on with: ${0##*/} daily-backups on"
        [[ ! -e $etc/backup.env ]] || good=
    else
        echo "Daily backups are on. The next one: $(state "$timer" NextElapseUSecRealtime)"
        trigger=$(TZ=UTC state "$timer" LastTriggerUSec)
        result=$(state intercord-backup Result)
        if [[ $(state intercord-backup SubState) == auto-restart* ]]; then
            echo 'The last attempt made no backup. Another one follows soon. See: journalctl -u intercord-backup'
            good=
        elif [[ $(state intercord-backup ActiveState) == activating ]]; then
            echo 'A backup is being made.'
        elif [[ $result != success ]]; then
            echo "The last daily backup FAILED or found problems ($result). See: journalctl -u intercord-backup"
            good=
        # The result is lost when the machine restarts. The first time that systemd
        # stores is that of turning it on, not of a run.
        elif [[ $trigger == *UTC ]] && (( $(date -d "$trigger" +%s) > $(stat -c %Y "$etc/backup.env") + 60 )) &&
            [[ -z $last || $(date -d "$time" +%s) -lt $(date -d "$trigger" +%s) ]]; then
            echo 'The last daily backup is not there or has problems. See: journalctl -u intercord-backup'
            good=
        fi
    fi
    [[ -n $good ]]
}

# For a restore on the same machine, also after one that was interrupted.
set_aside() {
    local old disk=
    installed
    [[ -e $etc/mongo-uri && -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    [[ $(state intercord-host ActiveState) == @(inactive|failed) ]] ||
        fail 'Stop the host first: systemctl stop intercord-host. Nothing was changed.'
    find_mongosh
    [[ ! -L $data ]] || fail "$data is a link, and its target would stay in use. Nothing was changed. Mount the disk at $data itself."
    # A disk stays where it is mounted. An empty one can be used as it is.
    if mountpoint -q "$data"; then
        [[ -z $(find "$data" -mindepth 1 -maxdepth 1 ! -name lost+found) ]] ||
            fail "$data is a disk of its own and cannot be moved. Nothing was changed. Stop intercord-db, mount the disk at another place to keep it, and mount an empty one here if you want. Then run this again."
        disk=1
    fi
    umask 022
    lock "$etc"
    old=$data.old-$(date -u +%Y%m%dT%H%M%SZ)
    systemctl stop intercord-db
    if [[ -z $disk && -e $data ]]; then
        mv -T -- "$data" "$old"
        echo "The data is now in $old."
    fi
    new_database
    echo "The database is empty. Now restore the community with: ${0##*/} mongo --restore"
}

mongo() {
    local settings
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    mapfile -t settings < <(grep -v '^#' "$etc/host.env" | grep .)
    cd /
    as_host mkdir -p -m 700 "$data/objects"
    as_host env -i "${settings[@]}" INTERCORD_MONGO_URI_FILE="$etc/mongo-uri" \
        INTERCORD_ATTACHMENT_OBJECT_DIR="$data/objects" "$opt/current/intercord-mongo" "$@"
}

delete_data() {
    [[ ! -e $opt && ! -e /etc/systemd/system/intercord-db.service ]] || fail 'Run intercord-host.sh remove first. Nothing was deleted.'
    # Without this file the setup was never finished, so there is no community.
    if [[ -e $etc/host.env ]]; then
        grep -xF "INTERCORD_ORIGIN=$1" "$etc/host.env" >/dev/null || fail 'This host serves another address. Nothing was deleted.'
    fi
    end_backups
    rm -rf -- /var/lib/intercord-host /var/lib/intercord-host.old-* /etc/intercord-host "${preview_folder:?}"
    remove_overrides
    rm -f -- "$stamp"
    if getent passwd intercord-host >/dev/null; then userdel intercord-host; fi
    echo "Deleted the community of $1, its files, its keys and the settings."
    [[ ! -e $backups ]] || echo "Its backups are still in $backups."
}

case "${1:-} $#" in
'install 3') install_release "$2" "$3" ;;
'setup 4') setup "$2" "$3" "$4" ;;
'setup 5') setup "$2" "$3" "$4" "$5" ;;
'setup 6') setup "$2" "$3" "$4" "$5" "$6" ;;
setup-from\ [456]) setup_from "${@:2}" ;;
'mongo 1') usage ;;
mongo\ *) mongo "${@:2}" ;;
'backup 1') backup ;;
daily-backups\ [234])
    case "$2 $#" in
    on\ *) daily_backups_on "${@:3}" ;;
    'off 2') daily_backups_off ;;
    *) usage ;;
    esac
    ;;
'link-previews 3')
    [[ $2 == on ]] || usage
    previews_on "$3"
    ;;
'link-previews 2')
    [[ $2 == off ]] || usage
    previews_off
    ;;
'status 1') status ;;
'set-aside 1') set_aside ;;
'rollback 1') rollback ;;
'remove 1')
    end_backups
    remove_releases
    rm -f -- "$stamp"
    rm -f -- "${media_folder:?}"/intercord-{media,unfurl}
    [[ ! -d $media_folder ]] || rmdir --ignore-fail-on-non-empty "$media_folder"
    rm -rf --one-file-system -- "${media_root:?}"
    echo "Removed the programs. The community is still in $data and its keys are in $etc."
    ;;
'delete-data 2') delete_data "$2" ;;
*) usage ;;
esac
