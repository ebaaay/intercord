#!/usr/bin/env bash
# Install, set up, update, go back or remove one community host: MongoDB, the
# storage worker, the gateway and the thumbnail service. Run as root. See
# README.md in this folder.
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
extras=(intercord-media.socket intercord-media@.service)
media_folder=/usr/local/lib/intercord
media_root=/var/lib/intercord-media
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
    [[ -x $build/gateway/bin/intercord_host && -x $build/intercord-mongo && -x $build/intercord-media ]] || fail "$build is not a finished build. Run build.sh first."
    [[ $("$mongod" --version 2>/dev/null) == 'db version v8.0.'* ]] || fail 'MongoDB 8.0 is needed. Give the path of its mongod.'
    getent passwd intercord-host >/dev/null ||
        useradd --system --no-create-home --home-dir "$data" --shell /usr/sbin/nologin intercord-host
    # Only this group may use the thumbnail service.
    groupadd --system --force intercord
    begin_release
    own_folder "$media_folder"
    own_folder "$media_root"
    cp -r "$build/gateway" "$staging/gateway"
    install -m 755 "$build/intercord-mongo" "$staging/intercord-mongo"
    install -m 755 "$build/intercord-media" "$staging/intercord-media"
    install -m 755 "$mongod" "$staging/mongod"
    chown -R root:root "$staging"
    chmod -R u=rwX,go=rX "$staging"
    ln -sfn "$opt/current/intercord-media" "$media_folder/intercord-media"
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

backup() {
    [[ -e $etc/host.env ]] || fail 'Run intercord-host.sh setup first.'
    install -d -o intercord-host -g intercord-host -m 700 "$backups"
    mongo --backup "$backups"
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
    rm -rf -- /var/lib/intercord-host /var/lib/intercord-host.old-* /etc/intercord-host
    remove_overrides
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
'set-aside 1') set_aside ;;
'rollback 1') rollback ;;
'remove 1')
    remove_releases
    rm -f -- "${media_folder:?}/intercord-media"
    [[ ! -d $media_folder ]] || rmdir --ignore-fail-on-non-empty "$media_folder"
    rm -rf --one-file-system -- "${media_root:?}"
    echo "Removed the programs. The community is still in $data and its keys are in $etc."
    ;;
'delete-data 2') delete_data "$2" ;;
*) usage ;;
esac
