#!/usr/bin/env bash
# For .github/workflows/voice-integration.yml: whether this run needs the group `long`. Says long=true or long=false.
#   needs-long.sh EVENT   in a checkout of the merge commit of a pull request, with its first parent
set -euo pipefail
if [[ $1 == pull_request ]]; then
    # Without the list of changed files it stops here, and the run is red.
    changed=$(git diff --name-only HEAD^1 HEAD)
    [[ -n $changed ]] || { echo 'No changed file was found.' >&2; exit 1; }
    while IFS= read -r file; do
        case $file in
            # Of the paths that start the workflow, these are the ones that most features change.
            apps/vencord/plugin/desktopMembership.ts | apps/vencord/plugin/memberRoute.ts | deploy/web/*) ;;
            *[Vv]oice* | services/sfu/* | deploy/coturn/* | deploy/intercord-turn*) echo long=true; exit ;;
        esac
    done <<<"$changed"
    echo long=false
else echo long=true; fi
