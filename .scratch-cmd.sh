set -euo pipefail
manifest=services/storage-mongo/Cargo.toml
cargo test --locked --manifest-path "$manifest" --lib worker::dispatch
cargo test --locked --manifest-path "$manifest" --test port discord_guild:: -- --ignored --test-threads=1
for test in timeout_rights::every_command_during_a_timeout neighbours::no_command_reads_the_rows_of_other_communities; do
    cargo test --locked --manifest-path "$manifest" --test port "$test" -- --ignored --exact
done
