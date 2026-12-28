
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
npm run check:member -- --jobs 1 --only member-forum || test "$?" -eq 1
node -e "const t=require(process.env.INTERCORD_HARNESS_CACHE+`"/results/results.json`"); if(t.outcomes.length!==1 || !t.outcomes[0].passed) process.exit(1)"

