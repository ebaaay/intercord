set -e
if [ "$1" = routes ]; then export R270_CLOSE=1; fi
mix local.hex --force >/dev/null; mix local.rebar --force >/dev/null
mix deps.get --check-locked >/dev/null; MIX_ENV=dev mix compile 2>&1 | tail -3
cp review270/review270.rs services/storage-mongo/tests/port/; sed -i 's/^mod roles;/mod review270;\nmod roles;/' services/storage-mongo/tests/port/main.rs
cargo build --release --manifest-path services/storage-mongo/Cargo.toml 2>&1 | tail -2
export R270_WORKER=$PWD/services/storage-mongo/target/release/intercord-mongo
ulimit -n 20000; export ELIXIR_ERL_OPTIONS="+Q 65536"
for s in "$@"; do case $s in quick) s=load; export R270_N=240 R270_QUICK=1;; big) s=load; export R270_N=1000 R270_QUICK=1;; *) unset R270_N R270_QUICK;; esac; echo "=== $s"; R270_DRIVER=review270/$s.mjs cargo test --manifest-path services/storage-mongo/Cargo.toml --test port -- --ignored --exact review270::drive --nocapture 2>&1 | grep -v "^ *Compiling\|^warning" | cut -c1-6000 || true; done
