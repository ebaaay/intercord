set -eu
cd tools/client-harness
npm ci --ignore-scripts --no-audit --no-fund
npm run setup
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
status=0
for run in 1 2; do
  echo "Full web run $run"
  npm run check -- --diagnostics --jobs 2 || status=1
done
exit $status
