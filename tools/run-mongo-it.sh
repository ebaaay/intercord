#!/usr/bin/env bash
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || ${RUNNER_OS:-} != Linux || ${RUNNER_ARCH:-} != X64 ]]; then
    echo 'Run the MongoDB integration workflow on a hosted Ubuntu x64 runner.' >&2
    exit 1
fi

# CI splits the port tests over several machines, and part 0 runs everything else.
# Without this, run all of it.
part=${PORT_TESTS_PART:-1} parts=${PORT_TESTS_PARTS:-1}
if ! [[ $parts =~ ^[1-9]$ && $part =~ ^[0-9]$ ]] || (( part > parts )); then
    echo 'PORT_TESTS_PART must be a number from 0 to PORT_TESTS_PARTS.' >&2
    exit 1
fi

umask 077
work=$(mktemp -d "${RUNNER_TEMP:?}/intercord-mongo.XXXXXXXXXX")
pids=()
cleanup() {
    local status=$?
    for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
    for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
    if (( status != 0 )); then
        # Report errors without dumping command attributes, documents or full logs.
        for log in "$work"/*.log; do
            [[ -f $log ]] || continue
            echo "Errors from ${log##*/}:" >&2
            jq -Rr 'fromjson? | select(.s == "E" or .s == "F") | [.c, .id, .msg] | @tsv' "$log" | tail -n 10 >&2 || true
        done
    fi
    rm -rf -- "$work"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# MongoDB Community Server, Ubuntu 24.04 x86_64. Pin both fields from
# https://downloads.mongodb.org/current.json; never resolve "latest" at runtime.
archive=mongodb-linux-x86_64-ubuntu2404-8.0.40
sha256=edaa3ca6b02ee9f48b980fbd435b463701dc24a881bd071739241d4aadafa9fa
curl --fail --silent --show-error --retry 6 --retry-delay 10 --retry-all-errors --max-time 120 \
    "https://fastdl.mongodb.org/linux/$archive.tgz" --output "$work/mongo.tgz"
echo "$sha256  $work/mongo.tgz" | sha256sum --check
tar -xzf "$work/mongo.tgz" -C "$work" --strip-components=2 "$archive/bin/mongod"
"$work/mongod" --version

ports=(27017 27018 27019)
run_phase() {
    local phase=$1 test_name=$2 port i pid deadline
    mkdir "$work/$phase"
    for port in "${ports[@]}"; do
        mkdir "$work/$phase/$port"
        "$work/mongod" --replSet intercord-it --port "$port" --bind_ip 127.0.0.1 --nounixsocket \
            --dbpath "$work/$phase/$port" --oplogSize 128 --wiredTigerCacheSizeGB 0.25 \
            >"$work/$phase-$port.log" 2>&1 &
        pids+=("$!")
    done

    # The Rust test verifies each dbPath, initiates the set and waits for the election.
    deadline=$((SECONDS + 60))
    for i in "${!ports[@]}"; do
        port=${ports[i]}
        until (echo >"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do
            if ! kill -0 "${pids[i]}" 2>/dev/null || (( SECONDS >= deadline )); then
                echo "mongod failed to start on port $port" >&2
                exit 1
            fi
            sleep 1
        done
    done

    INTERCORD_MONGO_TEST=1 INTERCORD_MONGO_DIR="$work" \
        timeout --kill-after=10s 3m cargo test --manifest-path tools/mongo-it/Cargo.toml --frozen \
            --test admission -- --ignored --exact "$test_name" --color never | tee "$work/$phase.result"
    # A stale test name or a missing #[ignore] must not turn into a green zero-test run.
    grep -q '^test result: ok\. 1 passed;' "$work/$phase.result"

    # Reuse only the ports, never the processes or their data directories.
    for pid in "${pids[@]}"; do kill "$pid"; done
    for pid in "${pids[@]}"; do wait "$pid"; done
    pids=()
}

# Once is enough, so only one machine does this.
if (( part == 0 || parts == 1 )); then
    run_phase source last_invite_transaction
    run_phase target fresh_replica_restore
    run_phase adapter adapter::atomic_admission
    run_phase binding adapter::canonical_discord_binding

    # Require every named pass even if an entire phase is accidentally omitted.
    grep -Fxq 'test last_invite_transaction ... ok' "$work/source.result"
    grep -Fxq 'test fresh_replica_restore ... ok' "$work/target.result"
    grep -Fxq 'test adapter::atomic_admission ... ok' "$work/adapter.result"
    grep -Fxq 'test adapter::canonical_discord_binding ... ok' "$work/binding.result"
fi

(( part > 0 )) || exit 0

# Exercise the gateway's real executable against isolated authenticated
# single-member replicas. Each test owns its database and verifies the worker
# from a clean process, so role and channel regressions cannot hide behind a
# previous test's state.
#
# The compiled tests name themselves. CI passes the commit that this change is
# compared with; without it, use the default branch.
base=${PORT_TESTS_BASE:-}
[[ -n $base ]] || base=refs/heads/main
git fetch --quiet --depth=1 origin "$base"
mkdir "$work/port-tests"
bash tools/port-tests.sh FETCH_HEAD "$work/port-tests" >"$work/port-tests.names"
mapfile -t port_test_names <"$work/port-tests.names"

# Every nth test, so that slow neighbours are shared out. Each name is in
# exactly one part.
all=${#port_test_names[@]}
for i in "${!port_test_names[@]}"; do
    (( i % parts == part - 1 )) || unset "port_test_names[i]"
done
echo "Part $part of $parts: ${#port_test_names[@]} of $all port tests"
(( ${#port_test_names[@]} > 0 ))

for test_name in "${port_test_names[@]}"; do
    TMPDIR="$work" INTERCORD_TEST_MONGOD="$work/mongod" \
        timeout --kill-after=10s 3m cargo test --manifest-path services/storage-mongo/Cargo.toml --frozen \
            --test port -- --ignored --exact "$test_name" --color never | tee "$work/port-$test_name.result"
    grep -Fxq "test $test_name ... ok" "$work/port-$test_name.result"
    grep -q '^test result: ok\. 1 passed;' "$work/port-$test_name.result"
done
