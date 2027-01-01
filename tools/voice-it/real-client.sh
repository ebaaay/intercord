#!/usr/bin/env bash
# Run on a throwaway Linux runner, as a normal user who may use sudo. Two Chromium clients with the plugin's own client
# code, against the real gateway, storage worker, MongoDB and SFU. Root makes the networks. Nothing of the host runs as root.
# INTERCORD_TEST_MONGOD is the absolute path of the pinned mongod, as for the tests of services/storage-mongo.
# `npm ci` must have run in the repository.
#   real-client.sh [GROUP]         run the checks of one group of lib/checks.mjs, `calls` without a name
#   real-client.sh --prove GROUP   break one thing per check of the group and require that check to fail
# VOICE_IT_RESULTS names a folder for the results. lib/verdict.mjs --acceptance judges those of all groups together.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
[[ -x ${INTERCORD_TEST_MONGOD:-} ]] || { echo 'Set INTERCORD_TEST_MONGOD to the pinned mongod.' >&2; exit 2; }
[[ $(id -u) != 0 ]] || { echo 'Run this as a normal user.' >&2; exit 2; }

# Debian keeps nft there.
PATH=$PATH:/usr/sbin:/sbin
for tool in nft openssl jq; do command -v "$tool" >/dev/null || { echo "This needs $tool." >&2; exit 2; }; done
prove=
if [[ ${1:-} == --prove ]]; then prove=1; shift; fi
group=${1:-calls}
results=${VOICE_IT_RESULTS:-}
[[ -z $results ]] || mkdir -p "$results"
built=$(mktemp -d)
trap 'sudo rm -rf -- "$built"' EXIT
mkdir -m 0700 "$built/host"
chmod 0711 "$built"
# These four have nothing in common, so they build at the same time.
bash "$here/setup.sh" >"$built/programs" & jobs=($!)
cargo build --quiet --locked --manifest-path "$root/services/sfu/Cargo.toml" & jobs+=($!)
cargo test --quiet --locked --manifest-path "$root/services/storage-mongo/Cargo.toml" --test port --no-run --message-format=json >"$built/store" & jobs+=($!)
(cd "$root" && mix deps.get --check-locked >/dev/null && MIX_ENV=dev mix compile >&2) & jobs+=($!)
for job in "${jobs[@]}"; do wait "$job"; done
: >"$built/lines"
status=0
# The test program that starts the database, and the worker that belongs to it.
tests=$(jq -r 'select(.target.name == "port" and .executable) | .executable' <"$built/store")
store=$(jq -r 'select(.target.name == "intercord-mongo" and .executable) | .executable' <"$built/store" | tail -n 1)
# The user of the SFU cannot read the files of this one.
install -m 0755 "${CARGO_TARGET_DIR:-$root/services/sfu/target}/debug/intercord-sfu" "$built/intercord-sfu"

sudo env PATH="$PATH" VOICE_IT_DIR="$(<"$built/programs")" VOICE_IT_UID="$(id -u)" VOICE_IT_GID="$(id -g)" \
    VOICE_IT_HOST_DIR="$built/host" INTERCORD_TEST_MONGOD="$INTERCORD_TEST_MONGOD" VOICE_IT_STORE_TESTS="$tests" VOICE_IT_STORE="$store" \
    VOICE_IT_REAL_SFU_BIN="$built/intercord-sfu" VOICE_IT_CLIENT_CHECKS="${VOICE_IT_CLIENT_CHECKS:-}" \
    VOICE_IT_GROUP="$group" VOICE_IT_PROVE="$prove" VOICE_IT_LINES="$built/lines" VOICE_IT_ADDRESS=11.77.0.1 VOICE_IT_TURN_USER=61077 \
    VOICE_IT_SFU="$here/parts/sfu.mjs" VOICE_IT_SIGNALING="$here/parts/signaling.mjs" VOICE_IT_PAGE="$here/parts/client-page.mjs" \
    VOICE_IT_TURN="$here/parts/turn.mjs" \
    unshare --net --mount --pid --fork --kill-child --mount-proc \
    timeout --kill-after=5s "${VOICE_IT_TIMEOUT:-900}" bash "$here/lib/init.sh" "$here/lib/run.mjs" client || status=$?
# A few chosen checks or a proof are no whole group, so they leave no result to judge.
if [[ -z $prove && -z ${VOICE_IT_CLIENT_CHECKS:-} ]]; then node "$here/lib/verdict.mjs" "--group=$group" "$built/lines" || status=1; fi
if [[ -n $results && -z $prove && -z ${VOICE_IT_CLIENT_CHECKS:-} ]]; then cp "$built/lines" "$results/$group.jsonl"; fi
exit "$status"
