#!/usr/bin/env bash
# Build the gateway, the storage worker, the thumbnail service and the link
# preview fetcher from this checkout. Run it as a normal user, not as root: building runs code of the
# dependencies.
#   deploy/host/build.sh OUTPUT-DIRECTORY
set -euo pipefail
[[ $EUID != 0 ]] || { echo 'Do not build as root.' >&2; exit 1; }
output=${1:?usage: build.sh OUTPUT-DIRECTORY}
[[ ! -e $output ]] || { echo "$output already exists." >&2; exit 1; }
root=$(readlink -f -- "$(dirname -- "${BASH_SOURCE[0]}")/../..")
mkdir -p "$output"
output=$(readlink -f -- "$output")
cd "$root"
mix deps.get --check-locked
MIX_ENV=prod mix release intercord_host --overwrite --path "$output/gateway"
cargo build --locked --release --manifest-path services/storage-mongo/Cargo.toml --bin intercord-mongo \
    --target-dir "$output/.cargo"
cargo build --locked --release --manifest-path services/media/Cargo.toml --bin intercord-media \
    --target-dir "$output/.cargo"
cargo build --locked --release --manifest-path services/unfurl/Cargo.toml --bin intercord-unfurl \
    --target-dir "$output/.cargo"
install -m 755 "$output"/.cargo/release/intercord-{mongo,media,unfurl} "$output/"
rm -rf -- "${output:?}/.cargo"
echo "Built $output."
