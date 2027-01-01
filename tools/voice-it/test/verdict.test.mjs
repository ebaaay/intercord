import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ACCEPTANCE, IMPLEMENTED, LATER, NOT_IMPLEMENTED, PARTS, realPart } from "../lib/checks.mjs";
import { EXIT, describe, describeAcceptance, judge, judgeAcceptance, parse } from "../lib/verdict.mjs";

const partList = stub => Object.fromEntries(PARTS.map(kind => [kind, { path: realPart(kind), stub }]));
const stubs = partList(true);
const good = () => [
    { parts: stubs },
    { faults: IMPLEMENTED },
    ...IMPLEMENTED.map(name => ({ name, status: "pass" })),
    ...NOT_IMPLEMENTED.map(name => ({ name, status: "not implemented" })),
    { end: true }
];
const partial = lines => judge(lines, { allowNotImplemented: true });

test("a complete partial run passes only when unfinished checks are allowed", () => {
    assert.equal(partial(good()).code, EXIT.ok);
    assert.equal(judge(good()).code, EXIT.notImplemented);
});

test("every implemented check is required by name", () => {
    for (const name of IMPLEMENTED) {
        const missing = partial(good().filter(line => line.name !== name));
        assert.equal(missing.code, EXIT.failed);
        assert.deepEqual(missing.problems, [`${name}: missing`]);
        for (const status of ["fail", "skipped", "not implemented", undefined]) {
            const result = partial(good().map(line => line.name === name ? { name, status } : line));
            assert.deepEqual(result.problems, [`${name}: ${status}`]);
        }
    }
});

test("an unfinished check can neither disappear nor claim a pass", () => {
    // The list is empty now, and has to work for the next one.
    const name = "one_more", unfinished = lines => judge(lines, { allowNotImplemented: true, notImplemented: [name] });
    const lines = [...good().slice(0, -1), { name, status: "not implemented" }, { end: true }];
    assert.equal(unfinished(lines).code, EXIT.ok);
    assert.equal(judge(lines, { notImplemented: [name] }).code, EXIT.notImplemented);
    assert.deepEqual(unfinished(good()).problems, [`${name}: missing`]);
    assert.equal(unfinished(lines.map(line => line.name === name ? { name, status: "pass" } : line)).code, EXIT.failed);
});

test("a run that stops early, repeats itself or reports unknown names fails", () => {
    const name = IMPLEMENTED[0];
    assert.equal(partial([]).code, EXIT.failed);
    assert.equal(partial(good().slice(0, -1)).code, EXIT.failed);
    assert.equal(partial(good().slice(1)).code, EXIT.failed);
    assert.equal(partial([{ name, status: "fail" }, ...good()]).code, EXIT.failed);
    assert.equal(partial([{ name: "renamed", status: "pass" }, ...good()]).code, EXIT.failed);
    assert.equal(partial([...good(), { name: "late", status: "pass" }]).code, EXIT.failed);
    assert.equal(partial(parse("{\"parts\":{}}\nnot json\n{\"end\":true}")).code, EXIT.failed);
});

test("the run names exactly the four parts, exactly once", () => {
    const real = { path: "/parts/part.mjs", stub: false };
    const wrong = [
        {}, null, [], "sfu", { sfu: real, signaling: real, page: real }, { ...partList(false), extra: real },
        { ...partList(false), turn: { path: "/parts/part.mjs" } }, { ...partList(false), turn: { path: "", stub: false } },
        { ...partList(false), turn: { path: "/parts/part.mjs", stub: "no" } }, { ...partList(false), turn: null }
    ];
    for (const parts of wrong) assert.equal(partial([{ parts }, ...good().slice(1)]).code, EXIT.failed, JSON.stringify(parts));
    assert.equal(partial([{ parts: stubs }, ...good()]).code, EXIT.failed);
    assert.equal(partial([{ parts: stubs }, { parts: partList(false) }, ...good().slice(1)]).code, EXIT.failed);
});

test("every implemented check needs a fault that it catches", () => {
    const withFaults = (...lines) => partial([{ parts: stubs }, ...lines, ...good().slice(2)]);
    assert.equal(withFaults({ faults: IMPLEMENTED }).code, EXIT.ok);
    for (const name of IMPLEMENTED) {
        const { code, problems } = withFaults({ faults: IMPLEMENTED.filter(other => other !== name) });
        assert.equal(code, EXIT.failed);
        assert.deepEqual(problems, [`${name}: has no entry in proofs, so nothing shows that it can fail`]);
    }
    for (const lines of [[], [{ faults: null }], [{ faults: IMPLEMENTED.join() }], [{ faults: IMPLEMENTED }, { faults: IMPLEMENTED }]]) {
        assert.equal(withFaults(...lines).code, EXIT.failed);
    }
});

test("the verdict names the file of every part, also when the run failed", () => {
    const parts = { ...partList(false), page: { path: "/parts/page.mjs", stub: false } };
    for (const lines of [good().slice(1), good().slice(1, -1)]) {
        const text = describe(partial([{ parts }, ...lines]));
        for (const kind of PARTS) assert.ok(text.includes(`${kind.padEnd(10)} ${kind === "page" ? "stub" : "real"} ${parts[kind].path}`), kind);
    }
});

test("milestone 15 is accepted only with every check implemented and every part real", () => {
    const lists = { implemented: ["one", "two"], notImplemented: [] };
    const run = (parts, options) => judge([{ parts }, { faults: ["one", "two"] }, { name: "one", status: "pass" }, { name: "two", status: "pass" }, { end: true }], { ...lists, ...options });
    const accepted = run(partList(false));
    assert.equal(accepted.code, EXIT.ok);
    assert.equal(accepted.accepted, true);
    assert.doesNotMatch(describe(accepted).join(), /NOT accepted/);
    for (const kind of PARTS) {
        const verdict = run({ ...partList(false), [kind]: { path: "/parts/stub.mjs", stub: true } });
        assert.equal(verdict.code, EXIT.notImplemented);
        assert.match(describe(verdict).join(), new RegExp(`NOT accepted: 0 checks not implemented, stub parts: ${kind}\\.`));
    }
    // A module that only declares itself real, from anywhere else, still counts as a stub.
    const claimed = run({ ...partList(false), sfu: { path: "/tmp/sfu.mjs", stub: false } });
    assert.equal(claimed.code, EXIT.notImplemented);
    assert.deepEqual(claimed.stubs, ["sfu"]);
    const open = judge([{ parts: partList(false) }, { faults: ["one"] }, { name: "one", status: "pass" }, { name: "two", status: "not implemented" }, { end: true }],
        { implemented: ["one"], notImplemented: ["two"] });
    assert.equal(open.code, EXIT.notImplemented);
});

// Everything that was on the list of milestone 15 before the runs with real parts, and is not a check of the stub run.
const REQUIRED = [
    "speaking_indicators_follow_the_audio", "a_freed_slot_never_plays_another_speaker", "a_full_room_reuses_slots_correctly",
    "join_is_denied_after_role_loss", "join_is_denied_after_channel_deny", "a_listen_seat_cannot_publish",
    "a_second_join_replaces_the_earlier_seat", "an_automatic_retry_never_takes_the_seat_of_another_device",
    "a_client_offering_direct_candidates_stays_relayed", "replayed_old_grant_is_refused", "grant_for_another_room_is_refused",
    "role_loss_ends_media", "channel_deny_ends_media", "channel_removal_ends_media", "timeout_ends_media", "kick_ends_media",
    "leaving_the_call_ends_media", "leaving_the_community_ends_media", "session_revoke_ends_media",
    "revocation_during_an_admission_leaves_no_seat", "lease_expiry_ends_media_with_the_gateway_stopped",
    "client_ends_the_call_itself_when_its_lease_runs_out", "sfu_closes_every_seat_after_losing_the_gateway",
    "losing_the_voice_capability_closes_the_call", "a_renewed_lease_keeps_the_call", "a_renewed_session_keeps_the_call",
    "unrelated_community_changes_keep_the_call", "a_network_change_keeps_the_call", "a_long_call_stays_up",
    "a_call_works_over_turn_with_tls_on_tcp", "clock_skew_neither_breaks_nor_extends_a_call", "a_reconnect_uses_a_new_grant",
    // The others of the groups, so that none can go unnoticed.
    "client_comes_back_by_itself_after_a_restart_of_the_real_gateway", "clients_cannot_reach_each_other_directly",
    "clients_cannot_reach_the_sfu_directly", "relay_to_another_peer_is_refused", "offers_contain_only_relay_candidates",
    "a_hears_b_over_turn_udp", "b_falls_back_to_turn_tcp_when_udp_is_blocked", "mute_silences_and_unmute_restores",
    "deafen_stops_playback_and_sending", "undeafen_keeps_an_earlier_mute", "joining_muted_sends_nothing",
    "client_stays_out_after_leaving", "a_lost_connection_resumes_the_same_call", "a_kick_ends_the_call_and_closes_the_microphone",
    "a_kick_says_so_while_the_sfu_does_not_answer", "the_screens_join_show_the_room_and_leave",
    "a_call_goes_on_while_another_view_is_open", "every_way_out_closes_the_microphone_and_the_seat",
    "an_own_address_never_leaves_the_client", "the_page_never_got_a_bearer",
    "a_client_that_hears_nothing_of_its_kick_is_silent_too", "strangers_and_other_communities_are_refused", "ban_ends_media",
    "a_full_room_refuses_the_next_one", "client_comes_back_by_itself_after_a_restart_of_the_real_worker",
    "client_comes_back_by_itself_after_a_restart_of_both", "who_lost_the_right_during_a_restart_stays_out", "packet_loss_and_jitter_leave_the_call_audible",
    "a_silent_member_keeps_the_call", "client_reconnects_by_itself_after_an_sfu_restart",
    "client_reconnects_by_itself_after_a_coturn_restart", "a_call_works_through_https_with_a_checked_certificate"
];

test("nothing the voice contract and the audit require has left the list", () => {
    const real = [...Object.values(ACCEPTANCE).flat(), ...NOT_IMPLEMENTED];
    assert.equal(new Set(real).size, real.length, "a check is in two groups");
    for (const name of REQUIRED) assert.ok(real.includes(name), name);
    assert.ok(![...real, ...IMPLEMENTED].some(name => LATER.includes(name)));
    // The one control that the milestone's check does not ask for. Nothing may join it here unnoticed.
    assert.deepEqual(LATER, ["push_to_talk_sends_only_while_held"]);
    // One pattern per item of "Acceptance boundary" in docs/voice-chat.md.
    for (const item of [/^a_hears_b/, /^mute/, /^deafen/, /^speaking/, /sfu_restart/, /^lease_expiry_ends/, /^revocation_during/, /^join_is_denied_after_role/,
        /^join_is_denied_after_channel/, /tcp_when_udp_is_blocked/, /coturn_restart/, /^a_lost_connection_resumes/]) {
        assert.ok([...real, ...IMPLEMENTED].some(name => item.test(name)), String(item));
    }
});

const groups = { one: ["first", "second"], two: ["third"] };
const realRun = (group, { parts = partList(false), status = "pass" } = {}) => [
    { group }, { faults: groups[group] }, { parts }, ...groups[group].map(name => ({ name, status })), { end: true }
];
const both = () => [realRun("one"), realRun("two")];
const accept = (runs, notImplemented = []) => judgeAcceptance(runs, { groups, notImplemented });

test("the groups together accept the milestone only if nothing is left over", () => {
    assert.equal(accept(both()).code, EXIT.ok);
    assert.equal(accept(both().reverse()).accepted, true);
    assert.match(describeAcceptance(accept(both())).join(), /passes its acceptance check/);
    const open = accept(both(), ["fourth"]);
    assert.equal(open.code, EXIT.notImplemented);
    assert.match(describeAcceptance(open).join("\n"), /not implemented {2}fourth\n.*NOT accepted: 1 checks/);
});

test("a group that is missing, repeated, unknown, broken or has a stub accepts nothing", () => {
    const wrong = [
        [], [realRun("one")], [...both(), realRun("two")], [...both(), [{ group: "three" }, { end: true }]], [realRun("one"), []],
        [realRun("one"), realRun("two").slice(0, -1)], [realRun("one"), realRun("two", { status: "fail" })],
        [realRun("one"), realRun("two").filter(({ name }) => name !== "third")], [realRun("one"), realRun("two").filter(line => !line.faults)],
        [realRun("one"), realRun("two", { parts: partList(true) })],
        [realRun("one"), [{ group: "one" }, ...realRun("two")]],
        ...PARTS.map(kind => [realRun("one"), realRun("two", { parts: { ...partList(false), [kind]: { path: "/tmp/part.mjs", stub: false } } })])
    ];
    for (const runs of wrong) assert.equal(accept(runs).code, EXIT.failed, JSON.stringify(runs));
});

test("lists without checks, or with one twice, accept nothing", () => {
    const judged = (lists, runs, notImplemented = []) => judgeAcceptance(runs, { groups: lists, notImplemented }).problems.join();
    const run = (group, names) => [{ group }, { faults: names }, { parts: partList(false) }, ...names.map(name => ({ name, status: "pass" })), { end: true }];
    assert.match(judged({}, []), /no group/);
    assert.match(judged({ one: [] }, [run("one", [])]), /one: has no check/);
    assert.match(judged({ one: ["first"], two: ["first"] }, [run("one", ["first"]), run("two", ["first"])]), /first: is listed twice/);
    assert.match(judged({ one: ["first"] }, [run("one", ["first"])], ["first"]), /first: is listed twice/);
});

test("the program exits with the verdict", () => {
    const directory = mkdtempSync(join(tmpdir(), "voice-it-"));
    const program = fileURLToPath(new URL("../lib/verdict.mjs", import.meta.url));
    try {
        const file = join(directory, "results");
        const run = (lines, ...flags) => {
            writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n"));
            return spawnSync(process.execPath, [program, file, ...flags], { encoding: "utf8" });
        };
        const ok = run(good(), "--allow-not-implemented");
        assert.equal(ok.status, 0);
        assert.ok(ok.stdout.includes(`NOT accepted: ${NOT_IMPLEMENTED.length} checks not implemented, stub parts: sfu, signaling, page, turn`));
        assert.equal(run(good()).status, 3);
        const skipped = run(good().slice(0, -2), "--allow-not-implemented");
        assert.equal(skipped.status, 1);
        assert.match(skipped.stdout, /missing/);
        const files = Object.keys(ACCEPTANCE).map(group => {
            const path = join(directory, group);
            writeFileSync(path, [
                { group }, { faults: ACCEPTANCE[group] }, { parts: partList(false) }, ...ACCEPTANCE[group].map(name => ({ name, status: "pass" })), { end: true }
            ].map(line => JSON.stringify(line)).join("\n"));
            return path;
        });
        const all = (...words) => spawnSync(process.execPath, [program, "--acceptance", ...words], { encoding: "utf8" });
        assert.equal(all(...files).status, NOT_IMPLEMENTED.length ? 3 : 0);
        assert.equal(all("--allow-not-implemented", ...files).status, 0);
        assert.equal(all("--allow-not-implemented", ...files.slice(1)).status, 1);
        const alone = (group, path) => spawnSync(process.execPath, [program, `--group=${group}`, path]).status;
        assert.equal(alone("calls", files[0]), 0);
        assert.equal(alone("access", files[0]), 1);
        assert.equal(alone("nothing", files[0]), 1);
        writeFileSync(files[0], readFileSync(files[0], "utf8").split("\n").filter(line => !line.includes("mute_silences")).join("\n"));
        assert.equal(alone("calls", files[0]), 1);
        const link = join(directory, "link");
        symlinkSync(fileURLToPath(new URL("../lib", import.meta.url)), link);
        assert.equal(spawnSync(process.execPath, [join(link, "verdict.mjs"), "--acceptance"]).status, 1, "through a link it judges nothing");
        rmSync(file);
        assert.equal(spawnSync(process.execPath, [program, file]).status, 1);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
