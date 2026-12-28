set -eu
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix services/identity --ignore-scripts --no-audit --no-fund
cd tools/client-harness
npm ci --ignore-scripts --no-audit --no-fund
npm run setup
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
npm run check:member -- --only keyboard-only --jobs 1 || true
