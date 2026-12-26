#!/usr/bin/env bash
# Kill a running harness at its busiest and require that no process, namespace or file outlives it.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/tmp"

members() { # processes in a given process namespace
    local link
    for link in /proc/[0-9]*/ns/pid; do
        [[ $(readlink "$link" 2>/dev/null) != "$1" ]] || basename "${link%/ns/pid}"
    done
}
networks() { # network namespaces held by the given processes
    local pid
    for pid in "$@"; do readlink "/proc/$pid/ns/net" 2>/dev/null || true; done | sort -u
}
holders() { # processes still using any of the given network namespaces
    local link
    for link in /proc/[0-9]*/ns/net; do
        if grep -Fxq -- "$(readlink "$link" 2>/dev/null)" <<<"$1"; then echo "$link"; fi
    done
}

for signal in KILL TERM INT; do
    # One log per run: the previous one already says that the browsers are up.
    log=$scratch/$signal.log
    : >"$log"
    # A background job ignores INT unless its default action is restored.
    TMPDIR=$scratch/tmp env --default-signal=INT bash "$here/run.sh" >"$log" 2>&1 &
    launcher=$!
    deadline=$((SECONDS + 60))
    until grep -q 'both browsers are up' "$log"; do
        if ! kill -0 "$launcher" 2>/dev/null || (( SECONDS >= deadline )); then
            cat "$log" >&2; echo 'The harness did not start.' >&2; exit 1
        fi
        sleep 0.2
    done
    sandbox=$(pgrep -P "$launcher" unshare) || { echo 'The sandbox process was not found.' >&2; exit 1; }
    space=$(readlink "/proc/$(pgrep -P "$sandbox")/ns/pid")
    [[ $space != "$(readlink /proc/self/ns/pid)" ]]
    mapfile -t before < <(members "$space")
    nets=$(networks "${before[@]}")
    count=$(wc -l <<<"$nets")
    # Two browsers, coturn, the SFU and four networks: anything less and this test shows nothing.
    if (( ${#before[@]} < 10 || count < 4 )); then echo "Only ${#before[@]} processes in $count networks were running." >&2; exit 1; fi
    kill -"$signal" "$launcher"
    wait "$launcher" 2>/dev/null || true
    deadline=$((SECONDS + 5))
    while [[ -n $(members "$space") || -n $(holders "$nets") ]]; do
        if (( SECONDS >= deadline )); then echo "SIG$signal left processes behind: $(members "$space" | xargs)" >&2; exit 1; fi
        sleep 0.1
    done
    if [[ -n $(ls -A "$scratch/tmp") ]]; then echo "SIG$signal left files behind: $(ls -A "$scratch/tmp")" >&2; exit 1; fi
    echo "SIG$signal: ${#before[@]} processes and $count networks gone, no files left"
done

# Kill it again while it still downloads, with an empty cache. The next setup must also clear what is left there.
export VOICE_IT_CACHE=$scratch/cache
downloading() { # the process namespace in which a new setup is running curl
    local pid
    deadline=$((SECONDS + 30))
    while true; do
        for pid in $(pgrep -x curl); do
            if tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -Fq "$VOICE_IT_CACHE/setup."; then readlink "/proc/$pid/ns/pid" && return; fi
        done
        if (( SECONDS >= deadline )); then echo 'The setup did not start a download.' >&2; return 1; fi
        sleep 0.05
    done
}
for round in 1 2; do
    TMPDIR=$scratch/tmp bash "$here/run.sh" >"$scratch/setup.log" 2>&1 &
    launcher=$!
    space=$(downloading)
    [[ $space != "$(readlink /proc/self/ns/pid)" ]]
    count=$(members "$space" | wc -l)
    leftovers=("$VOICE_IT_CACHE"/setup.*)
    kill -KILL "$launcher"
    wait "$launcher" 2>/dev/null || true
    deadline=$((SECONDS + 5))
    while [[ -n $(members "$space") ]]; do
        if (( SECONDS >= deadline )); then echo "SIGKILL during setup left processes behind: $(members "$space" | xargs)" >&2; exit 1; fi
        sleep 0.1
    done
    if (( ${#leftovers[@]} != 1 )); then echo "Setup $round found ${#leftovers[@]} unfinished downloads." >&2; exit 1; fi
    echo "SIGKILL during setup $round: $count processes gone, one unfinished download for the next setup to clear"
done
