#!/usr/bin/env bash
set -o pipefail
r=0
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port -- --ignored --test-threads=1 2>&1 | tee port.log || r=1
(cd services/elixir/gateway && mix deps.get --check-locked 2>&1 | tee ../../deps.log) || r=1
(cd services/elixir/gateway && mix test 2>&1 | tee ../../gateway.log) || r=1
cargo clippy --manifest-path services/storage-mongo/Cargo.toml --all-targets -- -D warnings 2>&1 | tee clippy.log || r=1
cargo fmt --all -- --check 2>&1 | tee fmt.log || r=1
exit $r