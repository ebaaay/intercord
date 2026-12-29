npm ci --ignore-scripts --no-audit --no-fund && { r=0; npm test || r=1; npm run typecheck || r=1; npm run lint || r=1; npm run format:check || r=1; exit $r; }
