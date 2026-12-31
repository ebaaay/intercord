import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const rule = {
    id: "r", name: "Words", enabled: true, trigger_type: 1, keyword_filter: ["a"], allow_list: [], exempt_roles: ["gone"], exempt_channels: []
};
const channels = [
    { id: "c-1", name: "general", type: "text", canSend: true }, { id: "cat", name: "Rooms", type: "category" }
];

// The page in the real settings window. `answer` gets each save and its number.
async function settings(answer = () => {}) {
    const ui = createRuntime(), closed = [], calls = [];
    let open, newest = [rule];
    const { openSettings, createSettingsSource } = ui.load("SettingsScreen.tsx", "", {
        openModal: render => { open = render; }, Modal: ({ children }) => children
    });
    const directory = {
        origin: "https://h.test", id: "retro", name: "R", members: [], canSend: true, channels, catalogRevision: 1,
        autoModeration: { version: 1 }, can: { manageCommunity: true }, roles: [{ id: "mods", name: "Mods" }]
    };
    const session = {
        memberId: "m_" + "A".repeat(43), readSettings: async () => undefined,
        async autoMod(change) {
            if (!change) return { state: "loaded", revision: 1 + calls.length, rules: newest };
            calls.push(change);
            return answer(calls.length, change);
        }
    };
    let refreshed = 0;
    const source = createSettingsSource(session, directory, () => refreshed++);
    openSettings(source, "automod");
    ui.render(() => open({ onClose: () => closed.push(1) }), {});
    await ui.settle();
    const inputs = type => ui.all(node => node.type === "input" && node.props.type === type);
    return {
        ui, closed, calls, source, directory, inputs, refreshed: () => refreshed,
        store: rules => { newest = rules; },
        name: () => inputs(undefined)[0],
        box: label => ui.all(node => node.type === "label" && ui.text(node).trim() === label)
            .flatMap(node => ui.all(inner => inner.type === "input" && inner.props.type === "checkbox", node))[0],
        async type(node, value) { node.props.onChange({ target: { value } }); await ui.settle(); },
        async submit() {
            ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} });
            await ui.settle();
        }
    };
}

test("a draft stays to be copied when the session or the right ends", async () => {
    const ended = await settings();
    await ended.type(ended.name(), "My long draft");
    ended.source.end();
    await ended.ui.settle();
    assert.equal(ended.name().props.value, "My long draft");
    assert.equal(ended.name().props.readOnly, true);

    const revoked = await settings();
    await revoked.type(revoked.name(), "My long draft");
    revoked.source.update({ ...revoked.directory, can: {} });
    await revoked.ui.settle();
    assert.equal(revoked.name().props.value, "My long draft");
    assert.equal(revoked.name().props.readOnly, true);
    assert.match(revoked.ui.text(), /You no longer have permission to save these changes/);
    await revoked.submit();
    assert.equal(revoked.calls.length, 0);

    for (const [state, says] of [["denied", /You can no longer change AutoMod rules/], ["unauthorized", /Your session has ended/]]) {
        const refused = await settings(() => ({ state }));
        await refused.type(refused.name(), "My long draft");
        await refused.submit();
        assert.match(refused.ui.text(), says);
        assert.equal(refused.name().props.value, "My long draft");
        assert.equal(refused.name().props.readOnly, true);
        assert.equal(refused.closed.length, 0);
        assert.equal(refused.refreshed(), 1);
        // Nothing can be saved, so nothing may hold the window.
        assert.doesNotMatch(refused.ui.text(), /unsaved changes/);
        refused.source.update({ ...refused.directory, can: {} });
        await refused.ui.settle();
        assert.equal(refused.name().props.value, "My long draft");
        await refused.submit();
        assert.equal(refused.calls.length, 1);
    }
});

test("an unclear save locks no draft away when the session ends", async () => {
    const page = await settings(() => ({ state: "indeterminate" }));
    await page.type(page.name(), "My long draft");
    await page.submit();
    page.source.end();
    await page.ui.settle();
    assert.equal(page.ui.all(({ props }) => props.className === "ic-automod-rules")[0].props.disabled, false);
    assert.equal(page.name().props.readOnly, true);
    assert.equal(page.box("Mods"), undefined, "only what is exempt is worth copying");
    assert.ok(page.box("gone"));
});

test("words may stand in lines or between commas, as in Discord", async () => {
    const page = await settings(() => ({ state: "saved", revision: 2 }));
    const area = number => page.ui.all(({ type }) => type === "textarea")[number];
    await page.type(area(0), "dog, cat,\n two words \n,");
    await page.type(area(1), "catalog,dogma");
    await page.submit();
    assert.deepEqual([...page.calls[0].rules[0].keyword_filter], ["dog", "cat", "two words"]);
    assert.deepEqual([...page.calls[0].rules[0].allow_list], ["catalog", "dogma"]);
});

test("exemptions are single choices, without categories, and nothing is dropped unseen", async () => {
    const page = await settings(() => ({ state: "saved", revision: 2 }));
    assert.equal(page.box("Rooms"), undefined);
    for (const label of ["Mods", "general"]) {
        page.box(label).props.onChange({ target: { checked: true } });
        await page.ui.settle();
    }
    assert.equal(page.box("gone").props.checked, true);
    await page.submit();
    assert.deepEqual([...page.calls[0].rules[0].exempt_roles], ["gone", "mods"]);
    assert.deepEqual([...page.calls[0].rules[0].exempt_channels], ["c-1"]);
    page.box("gone").props.onChange({ target: { checked: false } });
    await page.ui.settle();
    await page.submit();
    assert.deepEqual([...page.calls[1].rules[0].exempt_roles], ["mods"]);
});

test("an unclear save locks the fields, a limited one does not, and Reset takes the newer rules", async () => {
    const answers = [{ state: "limited", seconds: 7 }, { state: "indeterminate" }, { state: "conflict" }];
    const page = await settings(number => answers[number - 1]);
    const locked = () => page.ui.all(({ props }) => props.className === "ic-automod-rules")[0].props.disabled;
    await page.type(page.name(), "Mine");
    await page.submit();
    assert.match(page.ui.text(), /Try again in 7 seconds/);
    assert.equal(locked(), false);
    await page.submit();
    assert.equal(locked(), true);
    assert.equal(page.calls[1].request_id === page.calls[0].request_id, false);
    page.store([{ ...rule, name: "Theirs" }]);
    await page.submit();
    assert.equal(page.calls[2].request_id, page.calls[1].request_id);
    page.ui.button("Reset").props.onClick();
    await page.ui.settle();
    assert.equal(page.name().props.value, "Theirs");
    assert.equal(page.ui.button("Save changes"), undefined);
});

test("a rule with a mistake says so while it is folded", async () => {
    const page = await settings();
    await page.type(page.name(), "");
    assert.match(page.ui.text(), /Untitled rule · Enabled · Needs a change/);
    await page.submit();
    assert.equal(page.calls.length, 0);
});

test("the wait after too many saves is not taken for an unclear answer", async () => {
    const { createAutoMod } = createRuntime().load("membershipAutoMod.ts");
    const { RateLimitedResponse } = modules["./rateLimit"];
    const autoMod = createAutoMod({
        base: "/b", status: () => ({ state: "active" }), currentMember: () => true, stop() {},
        async send() { throw new RateLimitedResponse({ retryAfterMs: 6500, slowmode: false }); }
    });
    assert.deepEqual({ ...await autoMod("m", { revision: 1, rules: [], request_id: "a" }) }, { state: "limited", seconds: 7 });
});
