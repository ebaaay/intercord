set -e
npm ci --ignore-scripts
npm ci --prefix services/identity --ignore-scripts
mix deps.get --check-locked
MIX_ENV=dev mix compile
status=0
echo "== Desktop database"
cargo test --manifest-path services/storage-mongo/Cargo.toml --test port -- --ignored desktop || status=1
cd tools/client-harness
npm ci --ignore-scripts --no-audit --no-fund
npm run setup
sudo apt-get update
sudo apt-get install -y --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
echo "== Signed-in Vesktop"
npm run check:member || status=1
exit "$status"
