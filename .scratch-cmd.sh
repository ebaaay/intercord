export REVIEW_SUITE=a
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

status=0
case "$REVIEW_SUITE" in
 a)
   echo '=== Clean member run ==='
   npm run check:member --prefix tools/client-harness || status=1
   testlist="host-order screen-order transcript";;
 b)
   testlist="slowmode reconnect direct";;
esac
for fault in $testlist; do
  echo "=== $fault ==="
  python3 - "$fault" <<'PY'
import sys
from pathlib import Path
p=Path("tools/client-harness/member/member-admin.mjs")
s=p.read_text()
fault=sys.argv[1]
if fault == "slowmode":
    p=Path("services/storage-mongo/src/worker/chat.rs")
    s=p.read_text()
patches = {
 "host-order": (
   'const scopedOrder = ({channels}) => channels.filter(({categoryId}) => categoryId === to).map(({name}) => name);',
   'const scopedOrder = ({channels}) => channels.filter(({categoryId}) => categoryId === to).map(({name}) => name).reverse();'),
 "screen-order": (
   'await screenOrder([renamed, anchor], label + " in Vesktop");',
   '''await page.evaluate(name => {
      const rows = [...document.querySelectorAll(".ic-channel")];
      const moved = rows.find(row => row.textContent.trim() === name);
      const anchor = rows.find(row => row.textContent.trim() === "fixture-destination-anchor");
      anchor.after(moved);
    }, renamed);
    await screenOrder([renamed, anchor], label + " in Vesktop");'''),
 "transcript": (
   '    await setHidden(true);',
   '''    if (!onScreenOwner) await page.evaluate(({name, saved}) => {
      const retained = document.createElement("div");
      retained.id = "review-revoked-transcript";
      for (const part of [name, saved]) {
        const text = document.createElement("span");
        text.textContent = part;
        retained.append(text);
      }
      document.body.append(retained);
    }, {name: kept.slice(0, 17), saved: kept.slice(17)});
    await setHidden(true);
    if (!onScreenOwner) assert.equal(await page.locator("#review-revoked-transcript").textContent(), kept);'''),
 "slowmode": (
   'let slowmode_seconds = if bypass_slowmode { 0 } else { slowmode_seconds };',
   'let slowmode_seconds = if bypass_slowmode { 0 } else { slowmode_seconds.saturating_sub(15) };'),
 "reconnect": ('      old.terminate();', '      void old;'),
 "direct": (
   '      const direct = (method, suffix, body) => host.request("member permission check", path + suffix, {',
   '''      const direct = (method, suffix, body) => {
        if (suffix === "/channel-settings" && method === "POST") return Promise.resolve(new Response("{}", {status: 200}));
        return host.request("member permission check", path + suffix, {'''),
}
old,new=patches[fault]
assert s.count(old)==1, old
s=s.replace(old,new)
if fault=="direct":
    end='      for (const [operation, method, suffix, content] of ['
    s=s.replace(end,"      };\n"+end)
p.write_text(s)
PY
  npm run check:member --prefix tools/client-harness -- --only member-admin > "$RUNNER_TEMP/fault-$fault.log" 2>&1 || true
  grep -E '^PASS|^FAIL|^     |^[0-9]+ passed,' "$RUNNER_TEMP/fault-$fault.log" | tail -30 || tail -30 "$RUNNER_TEMP/fault-$fault.log"
  git restore -- tools/client-harness/member/member-admin.mjs services/storage-mongo/src/worker/chat.rs
done
echo '=== Fixture processes after runs ==='
ps -eo pid,args | awk '/mongod|[/]vesktop|Xvfb|gateway.exs/ && !/awk/ {print; found=1} END {exit found==1}' || status=1
exit "$status"
