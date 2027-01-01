import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const actor = "m_" + "A".repeat(43);
const server = {
    members: [{ id: actor, name: "Bob" }], channels: [], roles: [{ id: "mods", name: "Mods" }]
};

function details(action, changes) {
    const ui = createRuntime();
    const { auditDetails } = ui.load("auditText.tsx", "");
    ui.render(() => ui.element("ul", {}, ...auditDetails({ action, changes }, server)
        .map((line, key) => ui.element("li", { key }, line))), {});
    return ui.all(({ type }) => type === "li").map(line => ui.text(line));
}

test("deleted objects report their recorded values", () => {
    assert.deepEqual(details(32, [{ key: "color", old: "#ff0000" }, { key: "permissions", old: "8" }]),
        ["Color was #ff0000", "Permissions were Administrator"]);
    assert.deepEqual(details(12, [{ key: "topic", old: "Example" }]), ["Topic was Example"]);
    assert.deepEqual(details(42, [{ key: "inviter_id", old: actor }]), ["Created by Bob"]);
    for (const action of [11, 31, 33]) {
        const targetId = "removed";
        assert.deepEqual(details(action, [{ targetId, key: "name", old: "Gone" }, { targetId, key: "position", old: 2 }]),
            ["Gone: Name was Gone", "Gone: Position was 2"]);
    }
});

test("a changed picture is told without its hashes", () => {
    const [one, two] = ["a", "b"].map(digit => digit.repeat(32));
    assert.deepEqual(details(1, [{ key: "icon_hash", new: one }]), ["Changed the server icon"]);
    assert.deepEqual(details(1, [{ key: "icon_hash", old: one, new: two }]), ["Changed the server icon"]);
    assert.deepEqual(details(1, [{ key: "icon_hash", old: two }]), ["Removed the server icon"]);
});

test("replacing roles shows whose channel override changed and reports moved bits once", () => {
    const rule = { targetId: "general", aboutId: "mods" };
    assert.deepEqual(details(31, [
        { ...rule, key: "allow", old: "1024", new: "0" },
        { ...rule, key: "deny", old: "0", new: "1024" }
    ]), ["general: Denied for Mods: View Channels"]);
});

test("what moderators do in a private thread is told with names", () => {
    assert.deepEqual(details(111, [{ key: "member", new: actor }, { key: "invitable", old: true, new: false }]),
        ["Added Bob", "Let only moderators and the author add others"]);
    assert.deepEqual(details(111, [{ key: "member", old: actor }]), ["Removed Bob"]);
    assert.deepEqual(details(111, [{ key: "auto_archive_duration", old: 1440, new: 60 }]),
        ["Changed Auto-archive time (minutes) from 1440 to 60"]);
});

test("audit filters name message pins and unpins", () => {
    const { auditActions } = createRuntime().load("auditText.tsx", "");
    assert.equal(auditActions.get(74).label[1], "Pin Message");
    assert.equal(auditActions.get(75).label[1], "Unpin Message");
});
