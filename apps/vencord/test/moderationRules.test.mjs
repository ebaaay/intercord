import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { moderationKinds, moderationRefusal, reasonProblem } from "../plugin/moderationRules.ts";

const role = (id, position, administrator = false) => ({ id, name: id, position, hoist: false, color: null, administrator });
const everyone = role("everyone", 0), helper = role("helper", 1), staff = role("staff", 2), admin = role("admin", 3, true), top = role("top", 4);
const person = (id, ...roles) => ({ id, name: id, role: "Members", color: "#ffffff", roles, generation: 1 });
const all = { moderate: true, kick: true, ban: true };
const server = {
    ownerId: "owner", can: all, roles: [top, admin, staff, helper, everyone], channels: [],
    members: [
        person("owner"), person("staff", staff), person("peer", helper, staff), person("mixed", helper, top), person("chief", staff, top),
        person("admin", admin), person("helper", helper), person("plain")
    ]
};
const refusals = (me, target, view = server) => moderationKinds.map(kind => moderationRefusal(view, me, target, kind) ?? "ok");
const every = answer => [answer, answer, answer, answer];

test("the rule is the host's: rank decides, and nobody acts on the owner or themselves", () => {
    for (const [me, target, expected] of [
        ["staff", "helper", "ok"], ["staff", "plain", "ok"], ["staff", "peer", "rank"], ["staff", "admin", "rank"], ["staff", "mixed", "rank"],
        ["peer", "staff", "rank"], ["admin", "chief", "rank"], ["staff", "staff", "self"], ["owner", "owner", "self"],
        ["admin", "owner", "owner"], ["owner", "chief", "ok"], ["owner", "plain", "ok"], ["plain", "helper", "rank"]
    ]) assert.deepEqual(refusals(me, target), every(expected), `${me} on ${target}`);
});

test("an administrator cannot be timed out, but a running timeout can be ended", () => {
    // In the order timeout, endTimeout, kick, ban.
    for (const me of ["owner", "chief"]) assert.deepEqual(refusals(me, "admin"), ["administrator", "ok", "ok", "ok"]);
    const open = { ...server, roles: [top, { ...everyone, administrator: true }] };
    assert.deepEqual(refusals("owner", "plain", open), ["administrator", "ok", "ok", "ok"]);
    // An older host does not say which roles these are, so it has to answer.
    const silent = { ...server, members: server.members.map(member => ({ ...member, roles: member.roles.map(({ administrator: _, ...rest }) => rest) })) };
    assert.deepEqual(refusals("owner", "admin", { ...silent, roles: undefined }), every("ok"));
});

test("each action needs its own right", () => {
    for (const [can, expected] of [
        [{ moderate: true }, ["ok", "ok", "right", "right"]], [{ kick: true }, ["right", "right", "ok", "right"]],
        [{ ban: true }, ["right", "right", "right", "ok"]], [{ manageRoles: true }, every("right")], [undefined, every("right")]
    ]) assert.deepEqual(refusals("staff", "plain", { ...server, can }), expected);
});

test("someone who has left can only be banned", () => {
    assert.deepEqual(refusals("staff", "left"), ["gone", "gone", "gone", "ok"]);
    assert.deepEqual(refusals("owner", "left"), ["gone", "gone", "gone", "ok"]);
    // Position zero is not above position zero.
    assert.equal(moderationRefusal(server, "plain", "left", "ban"), "rank");
});

test("a reason follows the rule that the worker and the gateway share", () => {
    const cases = JSON.parse(readFileSync(new URL("../../../services/storage/fixtures/moderation-reasons.json", import.meta.url), "utf8"));
    const text = entry => entry.text.repeat(entry.repeat ?? 1);
    assert.ok(cases.accepted.length >= 8 && cases.refused.length >= 23);
    for (const entry of cases.accepted) assert.equal(reasonProblem(text(entry)), undefined, JSON.stringify(entry));
    for (const entry of cases.refused) assert.notEqual(reasonProblem(text(entry)), undefined, JSON.stringify(entry));
    assert.equal(reasonProblem("a\ud800"), "characters");
});
