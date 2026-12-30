r=0
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port discord_guild -- --ignored --test-threads=1 || r=1
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port directory:: -- --ignored --test-threads=1 || r=1
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --test port timeout_rights -- --ignored --test-threads=1 || r=1
cargo test --locked --manifest-path services/storage-mongo/Cargo.toml --lib discord_guild || r=1
exit "$r"
