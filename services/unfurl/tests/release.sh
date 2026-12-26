#!/bin/bash
# Shows that the test network and test trust root are not in a release build.
# Everything they need is behind #[cfg(test)], including the name searched for here.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${CARGO_TARGET_DIR:-target}
marker=intercord-unfurl-test-root

# Builds the release program and runs it against the checks in program.rs.
cargo test --locked --release --test program
cargo test --locked --no-run

# The search has to find the marker where it belongs, or finding nothing would mean nothing.
grep -qa "$marker" "$target"/debug/deps/intercord_unfurl-* || {
  echo "the marker is missing from the test program" >&2
  exit 1
}
for program in "$target"/release/intercord-unfurl "$target"/release/intercord-unfurl.exe; do
  [ -f "$program" ] || continue
  if grep -qa "$marker" "$program"; then
    echo "$program contains the test trust root" >&2
    exit 1
  fi
  echo "$program has no test network or trust root"
  exit 0
done
echo "no release program found" >&2
exit 1
