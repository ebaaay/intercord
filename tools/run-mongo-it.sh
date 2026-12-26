#!/usr/bin/env bash
set -euo pipefail

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted || ${RUNNER_OS:-} != Linux || ${RUNNER_ARCH:-} != X64 ]]; then
    echo 'Run the MongoDB integration workflow on a hosted Ubuntu x64 runner.' >&2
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
curl --fail --silent --show-error --retry 2 --max-time 120 \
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

run_phase source last_invite_transaction
run_phase target fresh_replica_restore
run_phase adapter adapter::atomic_admission
run_phase binding adapter::canonical_discord_binding

# Require every named pass even if an entire phase is accidentally omitted.
grep -Fxq 'test last_invite_transaction ... ok' "$work/source.result"
grep -Fxq 'test fresh_replica_restore ... ok' "$work/target.result"
grep -Fxq 'test adapter::atomic_admission ... ok' "$work/adapter.result"
grep -Fxq 'test adapter::canonical_discord_binding ... ok' "$work/binding.result"

# Exercise the gateway's real executable against isolated authenticated
# single-member replicas. Each test owns its database and verifies the worker
# from a clean process, so role and channel regressions cannot hide behind a
# previous test's state.
TMPDIR="$work" INTERCORD_TEST_MONGOD="$work/mongod" \
    timeout --kill-after=10s 3m cargo test --manifest-path services/storage-mongo/Cargo.toml --frozen \
        --test port -- --ignored --exact two_members_and_restart --color never | tee "$work/port-two-members.result"
grep -Fxq 'test two_members_and_restart ... ok' "$work/port-two-members.result"
grep -q '^test result: ok\. 1 passed;' "$work/port-two-members.result"

for test_name in \
    canonical_discord_identity_binding \
    durable_roles_update_permissions_atomically \
    departure_strips_assignments_and_member_overwrites \
    history_and_post_use_channel_local_sequences \
    paginated_member_history_uses_sequences_and_keeps_departed_authors \
    owner_can_replace_channel_catalog_and_restart_preserves_it \
    durable_member_timeouts \
    durable_member_kicks \
    timeouts_survive_kick_and_rejoin \
    hierarchy::kicks_and_timeouts_require_a_higher_role hierarchy::a_running_timeout_is_changed_only_from_above hierarchy::a_running_timeout_has_no_effect_on_an_administrator hierarchy::a_role_change_applies_to_the_next_kick_or_timeout hierarchy::exact_retries_keep_their_receipt_after_ranks_change \
    durable_forum_posts_replies_and_lifecycle \
    forum_listing_filters_sorts_and_binds_cursors \
    forum_restart_generation_and_binding_enforcement \
    forum_moderators_with_moderate_members_can_use_restricted_tags_and_lifecycle \
    attachments_require_current_channel_access_and_replay_nonces \
    attachment_limits_apply_to_new_writes_after_restart \
    denied_operations_do_not_report_an_invalid_session \
    two_communities::communities_sharing_a_database_stay_separate \
    voice_channels_are_listed_without_message_history \
    voice_admission_checks_one_snapshot \
    forum_limits::burst_is_shared_by_posts_and_replies \
    forum_limits::slowmode_is_per_member_and_channel \
    forum_limits::concurrent_writes_cannot_both_pass \
    forum_limits::readiness_requires_the_audit_index \
    forum_limits::threads_ahead_of_the_clock_do_not_extend_limits \
    forum_private_threads_are_author_and_moderator_only \
    schema::readiness_requires_every_listed_collection_and_index \
    schema::readiness_requires_index_keys_in_order \
    desktop::forced_cleanup \
    desktop::two_members; do

    TMPDIR="$work" INTERCORD_TEST_MONGOD="$work/mongod" \
        timeout --kill-after=10s 3m cargo test --manifest-path services/storage-mongo/Cargo.toml --frozen \
            --test port -- --ignored --exact "$test_name" --color never | tee "$work/port-$test_name.result"
    grep -Fxq "test $test_name ... ok" "$work/port-$test_name.result"
    grep -q '^test result: ok\. 1 passed;' "$work/port-$test_name.result"
done
