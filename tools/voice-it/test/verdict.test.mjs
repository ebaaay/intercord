import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IMPLEMENTED, LATER, NOT_IMPLEMENTED, PARTS, realPart } from "../lib/checks.mjs";
import { EXIT, describe, judge, parse } from "../lib/verdict.mjs";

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
    for (const name of NOT_IMPLEMENTED) {
        assert.deepEqual(partial(good().filter(line => line.name !== name)).problems, [`${name}: missing`]);
        assert.equal(partial(good().map(line => line.name === name ? { name, status: "pass" } : line)).code, EXIT.failed);
    }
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

test("nothing the voice contract and the audit require has left the list", () => {
    const names = [...IMPLEMENTED, ...NOT_IMPLEMENTED];
    assert.equal(new Set([...names, ...LATER]).size, names.length + LATER.length);
    assert.equal(names.length, 53);
    // The one control that the milestone's check does not ask for. Nothing may join it here unnoticed.
    assert.deepEqual(LATER, ["push_to_talk_sends_only_while_held"]);
    // One pattern per item of "Acceptance boundary" in docs/voice-chat.md and of the audit's list for this harness.
    for (const item of [
        /^a_hears_b/, /tcp_when_udp_is_blocked/, /^mute/, /^deafen/, /^speaking/, /sfu_restart/, /coturn_restart/, /gateway_restart/,
        /^client_reconnects_by_itself/, /_new_grant/, /^role_loss_ends/, /^channel_deny_ends/, /^timeout_ends/, /^kick_ends/, /^leaving_the_call_ends/,
        /^session_revoke_ends/, /^lease_expiry_ends.*gateway_stopped/, /^revocation_during_an_admission/, /^join_is_denied_after_role_loss/,
        /^join_is_denied_after_channel_deny/, /^replayed_old_grant/, /^grant_for_another_room/, /direct_candidates/, /never_takes_the_seat/, /lease_runs_out/, /^sfu_closes_every_seat/, /^a_network_change/,
        /^client_stays_out/, /packet_loss_and_jitter/, /long_call/, /full_room/, /turn_with_tls/, /clock_skew/, /^removal.*only_for_that_seat/, /^a_dropped_socket_keeps/
    ]) assert.ok(names.some(name => item.test(name)), String(item));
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
        assert.match(ok.stdout, /NOT accepted: 32 checks not implemented, stub parts: sfu, signaling, page, turn/);
        assert.equal(run(good()).status, 3);
        const skipped = run(good().slice(0, -2), "--allow-not-implemented");
        assert.equal(skipped.status, 1);
        assert.match(skipped.stdout, /missing/);
        rmSync(file);
        assert.equal(spawnSync(process.execPath, [program, file]).status, 1);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
