set -e; cd tools/client-harness; npm ci --ignore-scripts --no-audit --no-fund; npm run setup; sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0; sudo apt-get update -qq; sudo apt-get install -y --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
echo '=== MAIN PLUGIN ==='
npm run check:vesktop -- --plugin "$(cd ../.. && pwd)/main-plugin/apps/vencord/plugin" --only switch-channels,enter-probe --jobs 1 || true
rm scenarios/enter-probe.mjs; sed -i '/enter-probe/d' scenarios/index.mjs
echo '=== FIX, FULL SET ==='
npm run check:vesktop
