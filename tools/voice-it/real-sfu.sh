#!/usr/bin/env bash
# Run on a throwaway Linux runner. The production SFU must use a non-root uid.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
programs=$(bash "$here/setup.sh")
root=$(cd "$here/../.." && pwd)
target=${CARGO_TARGET_DIR:-$root/services/sfu/target}
cargo build --target-dir "$target" --locked --manifest-path "$root/services/sfu/Cargo.toml"
sudo env PATH="$PATH" VOICE_IT_DIR="$programs" VOICE_IT_REAL_SFU_BIN="$target/debug/intercord-sfu" \
    VOICE_IT_SFU="$here/parts/real-sfu.mjs" \
    unshare --net --mount --pid --fork --kill-child --mount-proc \
    timeout --kill-after=5s 150 bash "$here/lib/init.sh" "$here/lib/run.mjs" real-sfu
