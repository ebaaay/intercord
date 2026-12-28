set -eu
git fetch --depth=1 origin 36433037eb626723fc89b260cda4000b5a729ed9
git checkout --detach 36433037eb626723fc89b260cda4000b5a729ed9
set -eu
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix services/identity --ignore-scripts --no-audit --no-fund
cd tools/client-harness
npm ci --ignore-scripts --no-audit --no-fund
npm run setup
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
npm run check:member -- --jobs 2
