#!/usr/bin/env bash
# usage: port-tests.sh <base commit> <empty directory>
# Prints the name of every ignored port test, one per line. Fails when a test
# from the base commit is gone without being named in removed.txt, so that a test
# cannot disappear together with its entry in a list.
set -euo pipefail

base=$1
work=$2
removed=services/storage-mongo/tests/port/removed.txt

names() {
    # The gateway supervisor is not a test: desktop::two_members starts it.
    cargo test --locked --manifest-path "$1/services/storage-mongo/Cargo.toml" \
        --test port -- --ignored --list >"$work/list"
    sed -n 's/: test$//p' "$work/list" | { grep -Fxv desktop::supervisor::gateway || true; } |
        LC_ALL=C sort
}

# A file that main.rs does not declare is never compiled, so its tests would
# not even be missed.
for file in services/storage-mongo/tests/port/*.rs; do
    name=$(basename "$file" .rs)
    [[ $name == main ]] && continue
    # desktop.rs declares two of its own.
    [[ $name == supervisor || $name == sign_in ]] && parent=desktop || parent=main
    grep -Fxq "mod $name;" "services/storage-mongo/tests/port/$parent.rs" ||
        { echo "$file is not declared in $parent.rs." >&2; exit 1; }
done

names . >"$work/now"
[[ -s $work/now ]] || { echo 'No port tests found.' >&2; exit 1; }

git worktree add --quiet --detach "$work/base" "$base"
CARGO_TARGET_DIR="$PWD/services/storage-mongo/target" names "$work/base" >"$work/before"
git worktree remove --force "$work/base"

{ grep -v '^#' "$removed" || true; } | LC_ALL=C sort -u >"$work/removed"
gone=$(LC_ALL=C comm -23 "$work/before" "$work/now" | LC_ALL=C comm -23 - "$work/removed")
if [[ -n $gone ]]; then
    printf 'These port tests are gone. If that is intended, name them in %s:\n%s\n' \
        "$removed" "$gone" >&2
    exit 1
fi
back=$(LC_ALL=C comm -12 "$work/now" "$work/removed")
if [[ -n $back ]]; then
    printf 'These port tests exist. Take them out of %s:\n%s\n' "$removed" "$back" >&2
    exit 1
fi
cat "$work/now"
