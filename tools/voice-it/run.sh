#!/usr/bin/env bash
# Run the harness in throwaway user, network, mount and process namespaces. Needs no root and changes nothing on the host.
#   run.sh [--allow-not-implemented]   every check; without the flag, unfinished checks fail the run with exit code 3
#   run.sh --prove                     break one thing per check and require that check to fail
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mode=check
verdict=()
for flag in "$@"; do
    case $flag in
        --prove) mode=prove ;;
        --allow-not-implemented) verdict+=("$flag") ;;
        *) echo "Unknown option: $flag" >&2; exit 2 ;;
    esac
done

if ! unshare --user --map-root-user --net --mount --pid --fork true 2>/dev/null; then
    echo 'This host does not allow unprivileged user namespaces.' >&2
    echo 'On a throwaway Ubuntu machine: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0' >&2
    exit 1
fi
VOICE_IT_DIR=$(bash "$here/setup.sh")
cargo build --quiet --release --locked --manifest-path "$here/stub-sfu/Cargo.toml"
VOICE_IT_STUB_SFU=${CARGO_TARGET_DIR:-$here/stub-sfu/target}/release/voice-it-stub-sfu
export VOICE_IT_DIR VOICE_IT_STUB_SFU
# Results go to an unlinked file: written through descriptor 3, read back through 4, and gone however this ends.
results=$(mktemp)
exec 3>"$results" 4<"$results"
rm -- "$results"

# Killing the first process of the process namespace kills everything in it, and the networks go with it.
# It dies with unshare (--kill-child), and unshare dies with this script (--pdeathsig), whatever kills either.
sandbox=
cleanup() {
    [[ -z $sandbox ]] || { kill -KILL "$sandbox" 2>/dev/null || true; wait "$sandbox" 2>/dev/null || true; }
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
setpriv --pdeathsig KILL unshare --user --map-root-user --net --mount --pid --fork --kill-child --mount-proc \
    timeout --kill-after=5s "${VOICE_IT_TIMEOUT:-240}" bash "$here/lib/init.sh" "$here/lib/run.mjs" "$mode" </dev/null 4<&- &
sandbox=$!
status=0
wait "$sandbox" || status=$?
sandbox=
exec 3>&-
if [[ $mode == prove ]]; then exit "$status"; fi
(( status == 0 )) || echo "The sandbox exited with $status." >&2
judged=0
node "$here/lib/verdict.mjs" /dev/fd/4 "${verdict[@]}" || judged=$?
# A sandbox that broke after writing good results is still a broken run.
if (( judged == 0 && status != 0 )); then exit 1; fi
exit "$judged"
