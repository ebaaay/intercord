set -e
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix services/identity --ignore-scripts --no-audit --no-fund
mix deps.get --check-locked
MIX_ENV=dev mix compile
r=0
(cd services/elixir/gateway && mix test) || r=1
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port role_commands -- --ignored --test-threads=1 || r=1
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port desktop::message_actions -- --ignored --exact || r=1
exit "$r"
