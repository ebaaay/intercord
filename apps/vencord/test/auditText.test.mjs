import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const actor = "m_" + "A".repeat(43);
const server = {
    members: [{ id: actor, name: "Bob" }], channels: [], roles: [{ id: "mods", name: "Mods" }]
};

function headline(action, changes, targetId = "8100") {
    const ui = createRuntime();
    const { auditHeadline } = ui.load("auditText.tsx", "");
    ui.render(() => ui.element("p", {}, auditHeadline({ action, changes, targetId, userId: actor }, server)), {});
    return ui.text(ui.all(({ type }) => type === "p")[0]);
}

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

test("emoji are told with their names", () => {
    const [frog, toad] = ["frog", "toad"];
    assert.equal(headline(60, [{ key: "name", new: frog }]), "Bob created the emoji frog");
    assert.equal(headline(61, [{ key: "name", old: frog, new: toad }]), "Bob updated the emoji toad");
    assert.equal(headline(62, [{ key: "name", old: toad }]), "Bob deleted the emoji toad");
    assert.deepEqual(details(60, [{ key: "name", new: frog }]), ["With the name frog"]);
    assert.deepEqual(details(61, [{ key: "name", old: frog, new: toad }]), ["Changed the name from frog to toad"]);
    assert.deepEqual(details(62, [{ key: "name", old: toad }]), ["Name was toad"]);
});

test("stickers are told with their words, and a description can go without the sticker", () => {
    const words = { name: "Cat", description: "A cat", tags: "cat" };
    const all = side => Object.entries(words).map(([key, value]) => ({ key, [side]: value }));
    assert.equal(headline(90, all("new")), "Bob created the sticker Cat");
    assert.equal(headline(92, all("old")), "Bob deleted the sticker Cat");
    assert.equal(headline(91, [{ key: "tags", old: "cat", new: "dog" }]), "Bob updated the sticker 8100");
    assert.deepEqual(details(90, all("new")), ["With the name Cat", "With the description A cat", "With the tags cat"]);
    assert.deepEqual(details(91, [{ key: "description", old: "A cat" }, { key: "tags", old: "cat", new: "dog" }]),
        ["Cleared the description", "Changed the tags from cat to dog"]);
    assert.deepEqual(details(91, [{ key: "description", old: "A cat", new: "A dog" }]), ["Changed the description from A cat to A dog"]);
    assert.deepEqual(details(92, all("old")), ["Name was Cat", "Description was A cat", "Tags was cat"]);
});

test("the questions for new members are told without the IDs of answers", () => {
    const made = [{ key: "title", new: "Games?" }, { key: "type", new: 0 }, { key: "single_select", new: true }, { key: "required", new: false },
        { key: "in_onboarding", new: true }, { key: "options", aboutId: "12", new: "Chess: general" }];
    assert.equal(headline(163, made), "Bob created a new customization question");
    assert.deepEqual(details(163, made), ["With the title Games?", "Shown as multiple choice", "Set the customization question to single select",
        "Set the customization question to optional", "Asked when someone joins", "Created answer Chess: general"]);
    const changed = [{ key: "title", old: "Games?", new: "Play?" }, { key: "type", old: 0, new: 1 }, { key: "single_select", old: true, new: false },
        { key: "required", old: false, new: true }, { key: "in_onboarding", old: true, new: false }, { key: "options", old: "Chess, Go", new: "Go, Chess" },
        { key: "options", aboutId: "12", old: "Chess: general", new: "Chess: news" }, { key: "options", aboutId: "13", old: "Go: general" }];
    assert.equal(headline(164, changed), "Bob updated the customization question Play?");
    assert.deepEqual(details(164, changed), ["Changed the title from Games? to Play?", "Changed from multiple choice to a dropdown",
        "Set the customization question to multi select", "Set the customization question to required", "Not asked when someone joins",
        "Changed the order of the answers from Chess, Go to Go, Chess", "Changed answer Chess: general to Chess: news", "Deleted answer Go: general"]);
    const gone = [{ key: "title", old: "Play?" }, { key: "required", old: true }, { key: "options", aboutId: "12", old: "Chess: news" }];
    assert.equal(headline(165, gone), "Bob deleted the customization question Play?");
    assert.deepEqual(details(165, gone), ["Title was Play?", "Required was Yes", "Deleted answer Chess: news"]);
});

test("onboarding settings are told with the names of the channels", () => {
    const first = [{ key: "enabled", new: false }, { key: "default_channel_ids", aboutId: "general", new: "general" }];
    assert.equal(headline(166, first, null), "Bob started onboarding for this server");
    assert.deepEqual(details(166, first), ["Disabled Onboarding", "Added the default channel general"]);
    const later = [{ key: "enabled", old: false, new: true }, { key: "prompts", old: "One, Two", new: "Two, One" },
        { key: "default_channel_ids", aboutId: "general", old: "general" }];
    assert.equal(headline(167, later, null), "Bob updated onboarding for this server");
    assert.deepEqual(details(167, later),
        ["Enabled Onboarding", "Changed the order of the questions from One, Two to Two, One", "Removed the default channel general"]);
    // The same key in a rule of automatic moderation is something else.
    assert.deepEqual(details(141, [{ key: "enabled", old: false, new: true }]), ["Changed enabled from No to Yes"]);
});

test("the banner and a role's icon are told without their hashes", () => {
    const [one, two] = ["a", "b"].map(digit => digit.repeat(32));
    assert.deepEqual(details(1, [{ key: "banner_hash", new: one }]), ["Set the server banner"]);
    assert.deepEqual(details(1, [{ key: "banner_hash", old: one, new: two }]), ["Set the server banner"]);
    assert.deepEqual(details(1, [{ key: "banner_hash", old: two }]), ["Removed the server banner"]);
    assert.deepEqual(details(31, [{ key: "icon_hash", new: one }]), ["Set the icon"]);
    assert.deepEqual(details(31, [{ key: "icon_hash", old: one }, { key: "unicode_emoji", new: "🎮" }]), ["Removed the icon", "Set the unicode emoji"]);
    assert.deepEqual(details(31, [{ key: "unicode_emoji", old: "🎮" }]), ["Removed the unicode emoji"]);
});

test("the action filter names every type of the log", () => {
    const { auditActions } = createRuntime().load("auditText.tsx", "");
    for (const action of [60, 61, 62, 90, 91, 92, 163, 164, 165, 166, 167]) assert.ok(auditActions.get(action)?.label[1], String(action));
});
