cd tools/client-harness && npm ci --ignore-scripts --no-audit --no-fund && npm run setup && sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 && npm run check
