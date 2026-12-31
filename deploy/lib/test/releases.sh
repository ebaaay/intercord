#!/usr/bin/env bash
# Checks releases.sh without a real service: every command that it runs fails
# once, and the whole run is killed or interrupted at every command. Works in a
# temporary folder, as any user.
#   deploy/lib/test/releases.sh
# It starts itself again for each way to stop a run, all at the same time.
set -euo pipefail

here=$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")
work=$(mktemp -d)
trap 'rm -rf -- "${work:?}"' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }

# The service is a stand-in. $work/state says whether it runs, $work/running
# which version, and a version works when it holds the file "good".
cat >"$work/tool" <<TOOL
#!/usr/bin/env bash
set -euo pipefail
opt=$work/opt
unit_folder=$work/units
units=(one.service two.service)
extras=(more@.service)
. "$here/../releases.sh"
stopped() { [[ \$(<$work/state) == stopped ]]; }
works() { [[ -e $work/running/good ]]; }
restart() {
    ln -sfn "\$(readlink -f "\$opt/current")" $work/running
    works && cmp -s "\$opt/current/units/one.service" "\$unit_folder/one.service"
}
case \$1 in
install)
    begin_release
    cp "\$2/program" "\$staging/"
    if [[ -e \$2/good ]]; then touch "\$staging/good"; fi
    finish_release "\$2/units"
    ;;
rollback) rollback ;;
remove) remove_releases ;;
esac
TOOL
chmod 755 "$work/tool"

# Commands that count, and that fail or stop the run at one chosen step.
mkdir "$work/shims"
for command in chmod cp date find flock install ln mkdir mktemp mv readlink rm stat sync touch; do
    real=$(command -v "$command")
    cat >"$work/shims/$command" <<SHIM
#!/bin/sh
read -r step <$work/step
step=\$((step + 1))
echo "\$step" >$work/step
if [ "\$step" = "\${STOP_AT:-0}" ]; then
    [ "\$STOP_HOW" != fail ] || exit 1
    [ "\$STOP_WHEN" != after ] || $real "\$@" || true
    kill -"\$STOP_HOW" "\$TOOL_PID"
    exit 1
fi
exec $real "\$@"
SHIM
done
printf '#!/bin/sh\n[ "$1" != is-active ]\n' >"$work/shims/systemctl"
chmod 755 "$work"/shims/*

run() { # ARGUMENTS: run the tool with these commands
    echo 0 >"$work/step"
    # Without the shell's own lines about killed programs.
    { PATH="$work/shims:$PATH" bash -c 'export TOOL_PID=$$; exec "$0" "$@"' "$work/tool" "$@" >"$work/said" 2>&1; } 2>/dev/null
}
build() { # NAME good|bad
    mkdir -p "$work/$1/units"
    echo "$1" >"$work/$1/program"
    for unit in one two more@; do echo "$unit of $1" >"$work/$1/units/$unit.service"; done
    [[ $2 != good ]] || touch "$work/$1/good"
}
current() { cat "$work/opt/current/program"; }
units() { (cd "$work/units" && shopt -s nullglob && cat one.service two.service more*) | tr '\n' ' '; }
empty() {
    rm -rf -- "${work:?}/opt" "${work:?}/units" "${work:?}/running"
    mkdir "$work/units"
}
fresh() {
    empty
    echo stopped >"$work/state"
    run install "$work/first" || fail "the first install: $(cat "$work/said")"
    # A version from before the extra unit.
    rm "$work/opt/current/units/more@.service" "$work/units/more@.service"
    # Somebody starts it by hand.
    echo running >"$work/state"
    ln -sfn "$(readlink -f "$work/opt/current")" "$work/running"
}
for version in first second third; do build $version good; done
for version in broken worse; do build $version bad; done

# Every step fails, is killed or interrupted. Afterwards the links lead to whole
# versions, one that worked is still there, and the next run repairs the rest.
stop_everywhere() { # HOW WHEN ACTION
    local how=$1 when=$2 action=("$3") step steps link folder
    [[ $3 != install ]] || action+=("$work/third")
    fresh
    run install "$work/second" || fail "$(cat "$work/said")"
    for folder in opt units; do cp -a "$work/$folder" "$work/start-$folder"; done
    run "${action[@]}" || fail "$(cat "$work/said")"
    steps=$(<"$work/step")
    for ((step = 1; step <= steps; step++)); do
        rm -rf -- "${work:?}/opt" "${work:?}/units"
        for folder in opt units; do cp -a "$work/start-$folder" "$work/$folder"; done
        ln -sfn "$(readlink -f "$work/opt/current")" "$work/running"
        STOP_AT=$step STOP_HOW=$how STOP_WHEN=$when run "${action[@]}" || true
        for link in current previous; do
            [[ ! -L $work/opt/$link || -s $work/opt/$link/program ]] || fail "$how $when step $step of $3: $link leads nowhere"
        done
        [[ -s $work/opt/current/program ]] || fail "$how $when step $step of $3: there is no version"
        [[ -e $work/opt/current/good ]] || fail "$how $when step $step of $3: no version that works"
        run install "$work/third" || fail "$how $when step $step of $3, then: $(cat "$work/said")"
        [[ $(current) == third && $(units) == 'one of third two of third more@ of third ' ]] || fail "$how $when step $step of $3: not repaired"
        [[ $(find "$work/opt/releases" -mindepth 1 -maxdepth 1 | wc -l) -le 2 ]] || fail "$how $when step $step of $3: old versions are left"
        [[ -z $(find "$work/opt" "$work/units" -name '.new-*' -o -name '.link' -o -name '*.new') ]] ||
            fail "$how $when step $step of $3: leftovers"
        run rollback || fail "$how $when step $step of $3: nothing to go back to: $(cat "$work/said")"
    done
    echo "ok: $3, $how $when each of $steps steps"
}
if (($#)); then
    IFS=: read -r how when action <<<"$1"
    stop_everywhere "$how" "$when" "$action"
    exit
fi

# Failed updates keep the last version that worked, with its units.
fresh
for version in broken worse broken; do
    if run install "$work/$version"; then fail "$version was accepted"; fi
    grep 'does not work' "$work/said" >/dev/null || fail "$version: $(cat "$work/said")"
done
run rollback || fail "going back: $(cat "$work/said")"
[[ $(current) == first && $(units) == 'one of first two of first ' ]] || fail "went back to $(current) with $(units)"
if run rollback; then fail 'it went back to a version that never worked'; fi
[[ $(current) == first ]] || fail 'a refused rollback changed something'

# Between two that work it goes back and forth. Nothing piles up.
fresh
for version in second third; do run install "$work/$version" || fail "$version: $(cat "$work/said")"; done
[[ $(find "$work/opt/releases" -mindepth 1 -maxdepth 1 | wc -l) == 2 ]] || fail 'old versions pile up'
for version in second third second; do
    run rollback || fail "$(cat "$work/said")"
    [[ $(current) == "$version" && $(units) == "one of $version two of $version more@ of $version " ]] || fail "not back to $version"
done

# A folder that somebody else can change is refused.
for prepare in 'mkdir -m 777' 'ln -s /tmp'; do
    empty
    $prepare "$work/opt"
    if run install "$work/first"; then fail "accepted after: $prepare"; fi
    grep 'does not belong to root alone' "$work/said" >/dev/null || fail "$(cat "$work/said")"
done

for case in fail:before KILL:before KILL:after INT:after TERM:before TERM:after; do
    for action in install rollback; do "$0" "$case:$action" & done
done
for _ in {1..12}; do wait -n || fail 'a run that was stopped left a mess'; done

# A second run at the same time changes nothing.
fresh
exec {held}>"$work/opt/.lock"
flock "$held"
if run install "$work/second"; then fail 'two runs at once'; fi
exec {held}>&-
[[ $(current) == first ]] || fail 'the second run changed something'

run remove || fail "$(cat "$work/said")"
[[ ! -e $work/opt && -z $(ls -A "$work/units") ]] || fail 'something is left'
echo 'All checks passed.'
