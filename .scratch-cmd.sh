
set -e
sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
npm ci --ignore-scripts
npm ci --prefix services/identity --ignore-scripts
npx --no-install eslint tools/client-harness/{run.mjs,lib/operator.mjs,member/{operator,member-forum}.mjs}
cargo fmt --manifest-path services/storage-mongo/Cargo.toml --all -- --check
export INTERCORD_HARNESS_CACHE="$RUNNER_TEMP/member-forum-cache"
cd tools/client-harness
npm ci --ignore-scripts
npm run setup
npm test
result=0
for jobs in 2 1 2; do
  echo "Full member suite with --jobs $jobs"
  npm run check:member -- --jobs "$jobs" || result=1
done
exit "$result"

