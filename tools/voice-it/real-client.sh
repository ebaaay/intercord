#!/usr/bin/env bash
# Run on a throwaway Linux runner, as a normal user who may use sudo. Two Chromium clients with the plugin's own client
# code, against the real gateway, storage worker, MongoDB and SFU. Root makes the networks. Nothing of the host runs as root.
# INTERCORD_TEST_MONGOD is the absolute path of the pinned mongod, as for the tests of services/storage-mongo.
# `npm ci` must have run in the repository.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../.." && pwd)
[[ -x ${INTERCORD_TEST_MONGOD:-} ]] || { echo 'Set INTERCORD_TEST_MONGOD to the pinned mongod.' >&2; exit 2; }
[[ $(id -u) != 0 ]] || { echo 'Run this as a normal user.' >&2; exit 2; }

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
# The test program that starts the database, and the worker that belongs to it.
tests=$(jq -r 'select(.target.name == "port" and .executable) | .executable' <"$built/store")
store=$(jq -r 'select(.target.name == "intercord-mongo" and .executable) | .executable' <"$built/store" | tail -n 1)
# The user of the SFU cannot read the files of this one.
install -m 0755 "${CARGO_TARGET_DIR:-$root/services/sfu/target}/debug/intercord-sfu" "$built/intercord-sfu"

sudo env PATH="$PATH" VOICE_IT_DIR="$(<"$built/programs")" VOICE_IT_UID="$(id -u)" VOICE_IT_GID="$(id -g)" \
    VOICE_IT_HOST_DIR="$built/host" INTERCORD_TEST_MONGOD="$INTERCORD_TEST_MONGOD" VOICE_IT_STORE_TESTS="$tests" VOICE_IT_STORE="$store" \
    VOICE_IT_REAL_SFU_BIN="$built/intercord-sfu" VOICE_IT_CLIENT_CHECKS="${VOICE_IT_CLIENT_CHECKS:-}" \
    VOICE_IT_SFU="$here/parts/sfu.mjs" VOICE_IT_SIGNALING="$here/parts/signaling.mjs" VOICE_IT_PAGE="$here/parts/client-page.mjs" \
    unshare --net --mount --pid --fork --kill-child --mount-proc \
    timeout --kill-after=5s 420 bash "$here/lib/init.sh" "$here/lib/run.mjs" client
