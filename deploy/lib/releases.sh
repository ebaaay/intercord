# Install, switch and go back between versions of a service. Sourced by the
# scripts in deploy/identity and deploy/host, which set
#   opt       the folder of the versions, such as /opt/intercord-id
#   units     the unit files of the service, which belong to a version too
#   extras    more unit files, if any. Older versions may be without them, and
#             the service works without them
# and define
#   stopped   whether the service was stopped on purpose
#   works     whether the running service works
#   restart   restart everything and say whether it works then
#   switched  optional: what to do once the unit files of a version are in place
#
#   $opt/releases/NAME          one version: programs and unit files
#   $opt/releases/NAME/.works   this version has worked here
#   $opt/current, $opt/previous links to versions. previous is always one that
#                               worked, if there is any

unit_folder=${unit_folder:-/etc/systemd/system}
[[ -v extras ]] || extras=()
staging=''

fail() { echo "$*" >&2; exit 1; }

# A folder that root fills and runs programs from. Nobody else may change it.
own_folder() {
    if [[ -e $1 || -L $1 ]]; then
        [[ -d $1 && ! -L $1 && $(stat -c %u "$1") == "$EUID" && -z $(find "$1" -maxdepth 0 -perm /022) ]] ||
            fail "$1 exists, but does not belong to root alone. Look at it and remove it first."
    else
        mkdir -m 755 "$1"
    fi
}

# One run at a time.
lock() {
    exec {lock_file}>"$1/.lock"
    flock -n "$lock_file" || fail 'Another run is not finished yet.'
}

# Leaves the path of a new, empty version in $staging. It does not count until
# finish_release gives it its name, so a run may end at any moment before.
begin_release() {
    umask 022
    own_folder "$opt"
    lock "$opt"
    own_folder "$opt/releases"
    # What an interrupted run left behind.
    rm -rf -- "${opt:?}"/releases/.new-*
    trap '[[ -z $staging ]] || rm -rf -- "${staging:?}"' EXIT
    staging=$(mktemp -d "$opt/releases/.new-XXXXXX")
    chmod 755 "$staging"
}

# Where a link leads. Nothing without the link, but an error ends the run:
# versions that no link seems to need are deleted.
target() {
    if [[ -L $opt/$1 ]]; then readlink "$opt/$1"; fi
}

# Replace a link in one step.
point() {
    ln -sfn "$2" "$opt/.link"
    mv -T "$opt/.link" "$opt/$1"
}

# Stop a unit and take its file away.
remove_unit() {
    # A template such as name@.service stands for all that it started.
    local unit=$1 running=${1/@./@*.}
    # Also when somebody has deleted the unit file while it runs.
    systemctl stop "$running" 2>/dev/null || true
    if systemctl is-active --quiet "$running"; then fail "$unit does not stop. Nothing more was removed."; fi
    # Nobody can enable a template itself.
    [[ ! -e $unit_folder/$unit || $unit == *@.* ]] || systemctl disable "$unit"
    rm -f -- "${unit_folder:?}/${unit:?}" "${unit_folder:?}/.${unit:?}.new"
}

use_release() {
    local unit
    for unit in "${extras[@]}"; do
        [[ -e $opt/$1/units/$unit ]] || remove_unit "$unit"
    done
    for unit in "${units[@]}" "${extras[@]}"; do
        [[ -e $opt/$1/units/$unit || " ${extras[*]} " != *" $unit "* ]] || continue
        install -m 644 "$opt/$1/units/$unit" "$unit_folder/.$unit.new"
        mv "$unit_folder/.$unit.new" "$unit_folder/$unit"
    done
    point current "$1"
    systemctl daemon-reload
    if declare -F switched >/dev/null; then switched; fi
}

start_release() {
    if stopped; then
        echo "The service is stopped. Start it with: systemctl start ${units[*]}"
    elif restart; then
        touch "$opt/current/.works"
        echo 'Restarted, and it works.'
    else
        fail "This version does not work. Go back with: ${0##*/} rollback"
    fi
}

# UNITS-FOLDER: where the unit files of the new version are.
finish_release() {
    local unit name before old keep
    mkdir "$staging/units"
    for unit in "${units[@]}" "${extras[@]}"; do install -m 644 "$1/$unit" "$staging/units/"; done
    name=releases/$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM
    before=$(target current)
    # A version that somebody started by hand and that works now is good too.
    if [[ -n $before ]] && ! stopped && works; then touch "$opt/$before/.works"; fi
    sync -f "$staging"
    mv -T "$staging" "$opt/$name"
    staging=''
    if [[ -n $before && (-e $opt/$before/.works || ! -e $opt/previous) ]]; then point previous "$before"; fi
    use_release "$name"
    echo "Installed $opt/$name."
    keep=$(target previous)
    for old in "$opt"/releases/*; do
        [[ $old == "$opt/$name" || $old == "$opt/$keep" ]] || rm -rf -- "${old:?}"
    done
    start_release
}

rollback() {
    local before after
    own_folder "$opt"
    lock "$opt"
    before=$(readlink "$opt/previous") && [[ -d $opt/$before ]] || fail 'There is no version before this one.'
    after=$(readlink "$opt/current")
    use_release "$before"
    # Only a version that worked is worth going back to.
    if [[ -e $opt/$after/.works && $after != "$before" ]]; then
        point previous "$after"
    else
        rm -f -- "${opt:?}/previous"
    fi
    echo "Switched back to $opt/$before."
    start_release
}

# Stop everything and take away the programs and units.
remove_releases() {
    local unit
    for unit in "${units[@]}" "${extras[@]}"; do remove_unit "$unit"; done
    systemctl daemon-reload
    systemctl reset-failed "${units[@]}" "${extras[@]}" 2>/dev/null || true
    rm -rf -- "${opt:?}"
}

# Settings from `systemctl edit`. They go with the data, not with the programs.
remove_overrides() {
    local unit
    for unit in "${units[@]}" "${extras[@]}"; do rm -rf -- "${unit_folder:?}/${unit:?}.d"; done
    systemctl daemon-reload
}
