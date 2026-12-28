set -eu
cd tools/client-harness
npm ci --ignore-scripts --no-audit --no-fund
npm run setup
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
status=0
for run in 1 2; do
  echo "Full vesktop run $run"
  npm run check:vesktop -- --diagnostics --jobs 2 || status=1
done
exit $status
