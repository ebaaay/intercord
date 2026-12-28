set -Ee
trap 'tail -70 "$RUNNER_TEMP/review-prep.log" 2>/dev/null || true' ERR
export INTERCORD_HARNESS_CACHE="$RUNNER_TEMP/harness"
test "$(git cat-file -p HEAD | sed -n 's/^parent //p')" = 30665266be9217377c72676ba37aa8bf3f31403d
(
  set -Ee
trap 'tail -70 "$RUNNER_TEMP/review-prep.log" 2>/dev/null || true' ERR
  npm ci --ignore-scripts --no-audit --no-fund
  npm ci --prefix services/identity --ignore-scripts --no-audit --no-fund
  npm ci --prefix tools/client-harness --ignore-scripts --no-audit --no-fund
  mix deps.get --check-locked
  MIX_ENV=dev mix compile
  npm run setup --prefix tools/client-harness
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  cargo test --manifest-path services/storage-mongo/Cargo.toml --locked --test port --no-run
) > "$RUNNER_TEMP/review-prep.log" 2>&1

python3 - <<'PY'
from pathlib import Path
p=Path("apps/vencord/plugin/GuildChannels.tsx")
s=p.read_text()
old='id={ids.category(key)} guildId={ids.guild} name={name} collapsed='
new='id={ids.category(key)} guildId={ids.guild} name={name === "Fixture channel source" ? "Fixture channel destination" : name === "Fixture channel destination" ? "Fixture channel source" : name} collapsed='
assert s.count(old)==1, old
p.write_text(s.replace(old,new))
PY
npm run check:member --prefix tools/client-harness -- --only member-admin > "$RUNNER_TEMP/category.log" 2>&1 || true
grep -E '^PASS|^FAIL|^     |^[0-9]+ passed,' "$RUNNER_TEMP/category.log" | tail -24
git restore -- apps/vencord/plugin/GuildChannels.tsx
