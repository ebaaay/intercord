import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { alice, answered, channel, createHost, games, sounds } from "./onboardingFixture.mjs";

const ids = ["welcome", "general", "arcade", "music", "forum"];
// Eight channels: four for text, a forum, and three that do not count as ones to write in.
const channels = [...ids.map(id => channel(id, { type: id === "forum" ? "forum" : "text" })), ...["news", "rules", "lounge"].map((id, at) => channel(id, { number: String(200 + at), type: id === "lounge" ? "voice" : "announcement" }))];
const numbers = channels.map(({ number }) => number), enough = numbers.slice(0, 7);
const both = { manageCommunity: true, editRoles: true };
const stored = { enabled: false, below: false, defaults: enough, questions: [games, sounds], revision: 4 };

async function open(setup = stored, { can = both } = {}) {
    const host = createHost(answered, setup), dialogs = [], focused = [], left = [];
    const ui = createRuntime({
        globals: { document: { activeElement: null } },
        commit(_tree, all) { for (const node of all(({ props }) => props.ref)) node.props.ref.current = { focus: () => focused.push(node.props["aria-label"] ?? node.props.className ?? ui.text(node)) }; }
    });
    const { createSettingsSource, SettingsScreen } = ui.load("SettingsScreen.tsx", "", {
        discordText: (_hash, english) => english, openModal: render => dialogs.push(render),
        FormSwitch: ({ title, description, value, disabled, onChange }) => ({ type: "switch", props: { "aria-label": title, value, disabled, onChange, children: description } }),
        Modal: ({ title, children }) => ui.element("section", { "aria-label": title }, children)
    });
    const { createOnboardingState } = ui.load("onboardingState.ts", "", {});
    const session = { memberId: alice, readSettings: async () => null, onboarding: action => host.onboarding(action) }, state = createOnboardingState(session, "9");
    const server = { name: "Retro", members: [], can, onboarding: { guildId: "9" }, channels, categories: undefined };
    const source = createSettingsSource(session, server, () => {}, undefined, undefined, () => state);
    const draw = () => ui.render(() => [
        ui.element(SettingsScreen, { key: "page", modal: { onClose: () => left.push(true) }, source, onLeave() {} }),
        ...dialogs.map((render, key) => ui.element(() => render({ onClose: () => { dialogs.length = 0; draw(); } }), { key }))
    ], {});
    draw();
    await ui.settle();
    const run = async work => { await work(); await ui.settle(); };
    const control = name => { const node = ui.find(name) ?? ui.button(name); assert.ok(node, "There is no " + name); return node.props; };
    return {
        ui, host, source, server, focused, left, run, draw,
        press: name => run(() => { const { disabled, onClick } = control(name); assert.ok(!disabled, name + " is disabled"); onClick(); }),
        set: (name, value) => run(() => control(name).onChange(value)),
        pick: (name, value) => run(() => control(name).onChange({ currentTarget: { value } })),
        status: () => ui.text(ui.all(({ props }) => props.className === "ic-settings-status")[0]),
        bar: () => !!ui.find("Unsaved changes"),
        save: () => run(() => ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} })),
        disabled: name => !!control(name).disabled,
        refresh: () => state.refresh(),
        // Another editor, whose change comes with a notice.
        other: change => run(() => { host.setup = { ...host.setup, ...change, revision: host.setup.revision + 1 }; return state.refresh(); })
    };
}

test("only who may manage both the server and its roles gets the page", async () => {
    for (const can of [{ manageCommunity: true }, { editRoles: true }, {}]) {
        const { ui } = await open(stored, { can });
        assert.equal(ui.button("Onboarding"), undefined);
        assert.equal(ui.find("Enable Onboarding"), undefined);
    }
    const page = await open();
    await page.press("Onboarding");
    assert.ok(page.ui.find("Enable Onboarding"));
});

const start = async (setup, more) => {
    const page = await open(setup, more);
    await page.press("Onboarding");
    page.host.calls.length = 0;
    return page;
};

test("the page counts the missing channels, and switching on waits for them", async () => {
    const page = await start({ ...stored, defaults: [numbers[0], numbers[5]] });
    assert.match(page.ui.text(), /2 chosen, 5 missing/);
    assert.match(page.ui.text(), /1 text channels or forums, 4 missing/);
    assert.equal(page.disabled("Enable Onboarding"), true);
    for (const number of [1, 2, 3, 4, 6].map(at => numbers[at])) {
        await page.pick("Default Channels: Add Channels", number);
        await page.press("Add Channels");
    }
    assert.match(page.ui.text(), /7 chosen/);
    assert.doesNotMatch(page.ui.text(), /missing/);
    await page.set("Enable Onboarding", true);
    assert.equal(page.host.sent().length, 0, "nothing is sent before Save");
    await page.save();
    assert.equal(page.status(), "Saved.");
    assert.equal(page.bar(), false);
    const [{ setup, revision }] = page.host.sent();
    assert.deepEqual([setup.enabled, setup.defaults.toSorted(), setup.questions.length, revision], [true, enough.toSorted(), 2, 4]);
    await page.press("Remove #welcome");
    assert.match(page.ui.text(), /can’t be on with these default channels/);
    await page.save();
    assert.equal(page.host.sent().length, 1, "it must not be sent");
    await page.set("Enable Onboarding", false);
    await page.save();
    assert.equal(page.host.sent().length, 2);
});

test("a question is written with its answers, and is saved only when it is complete", async () => {
    const page = await start({ ...stored, questions: [] });
    await page.press("Add a Question");
    await page.set("Question", "What brings you here?");
    await page.set("Allow multiple answers", false);
    await page.set("Required", true);
    await page.set("Title of answer 1", " Music ");
    await page.save();
    assert.equal(page.host.sent().length, 0, "an answer without a channel is not complete");
    await page.pick("Channels of answer 1: Add Channels", numbers[3]);
    await page.run(() => page.ui.all(({ type, children }) => type === "button" && page.ui.text(children) === "Add Channels").at(-1).props.onClick());
    await page.press("Add answer");
    await page.set("Title of answer 2", "Talk");
    await page.pick("Channels of answer 2: Add Channels", numbers[7]);
    await page.run(() => page.ui.all(({ type, children }) => type === "button" && page.ui.text(children) === "Add Channels").at(-1).props.onClick());
    await page.press("Move answer 2 up");
    await page.save();
    assert.deepEqual(page.host.sent()[0].setup.questions, [{
        title: "What brings you here?", menu: false, single: true, required: true, joining: true, answers: [{ title: "Talk", channels: [numbers[7]] }, { title: "Music", channels: [numbers[3]] }]
    }]);
    assert.equal(page.status(), "Saved.");
});

test("questions can be moved and deleted, and Reset brings them back", async () => {
    const page = await start();
    const names = () => page.ui.all(({ type }) => type === "bdi").map(node => page.ui.text(node)).filter(text => text.endsWith("?"));
    assert.ok(page.ui.find(`Edit ${games.title} Asked when joining, required`), "the name has all that is visible");
    await page.press(`Move ${sounds.title} up`);
    assert.deepEqual(names(), [sounds.title, games.title]);
    await page.press(`Delete ${games.title}`);
    assert.deepEqual([names(), page.bar()], [[sounds.title], true]);
    await page.press("Reset");
    assert.deepEqual([names(), page.bar(), page.host.sent().length], [[games.title, sounds.title], false, 0]);
    await page.press(`Delete ${games.title}`);
    await page.save();
    assert.deepEqual(page.host.setup.questions.map(({ id }) => id), [sounds.id]);
});

test("another editor's save keeps what this one changed, also if the notice comes late", async () => {
    const page = await start();
    await page.press("Remove #welcome");
    await page.other({ questions: [sounds] });
    assert.match(page.status(), /Someone else changed the questions first\. Your changes were not saved and are still here/);
    assert.equal(page.ui.find(`Edit ${games.title} Asked when joining, required`), undefined);
    assert.ok(page.ui.find(`Edit ${sounds.title} Asked when joining`));
    await page.save();
    assert.deepEqual([page.host.setup.defaults, page.host.setup.questions.length, page.status()], [enough.slice(1), 1, "Saved."]);

    const late = await start();
    await late.press("Remove #welcome");
    late.host.setup = { ...late.host.setup, defaults: enough.slice(0, 6), revision: 5 };
    await late.save();
    assert.match(late.status(), /Someone else changed the default channels first\. Your changes were not saved/);
    assert.deepEqual(late.host.setup.defaults, enough.slice(0, 6), "theirs must stay until this editor saves again");
    await late.save();
    assert.deepEqual(late.host.setup.defaults, enough.slice(1, 6), "both removals count");
    await late.press(`Move ${sounds.title} up`);
    await late.other({ questions: [sounds] });
    assert.match(late.status(), /You changed the questions too\. If you save, your version replaces theirs/);
    await late.press("Reset");
    await late.other({ enabled: true });
    assert.equal(late.ui.find("Enable Onboarding").props.value, true, "without a change of their own they simply see it");
});

test("a channel that comes back while somebody edits stays, and nobody is blamed", async () => {
    const page = await start({ ...stored, defaults: enough.slice(1) });
    await page.press("Remove #general");
    page.host.setup = { ...page.host.setup, defaults: enough };
    await page.run(() => page.refresh());
    assert.ok(page.ui.find("Remove #welcome"));
    assert.equal(page.ui.find("Remove #general"), undefined);
    assert.doesNotMatch(page.status(), /Someone else/);
    await page.save();
    assert.deepEqual(page.host.setup.defaults, [enough[0], ...enough.slice(2)]);
});

test("a lost answer is looked up, and a refusal says why and keeps the draft", async () => {
    const page = await start();
    await page.press("Remove #welcome");
    page.host.next = [({ setup }) => { page.host.setup = { ...page.host.setup, ...structuredClone(setup), revision: 5 }; return { state: "unclear" }; }];
    await page.save();
    assert.deepEqual([page.status(), page.bar()], ["Saved.", false]);
    for (const [state, said] of [["below", /Nothing was saved, because too few default channels are left/], ["invalid", /visible to @everyone and to you/], ["denied", /Manage Server and Manage Roles/], ["unclear", /Couldn’t confirm/]]) {
        await page.press("Remove #general");
        page.host.next = [{ state }];
        await page.save();
        assert.match(page.status(), said);
        assert.equal(page.bar(), true);
        await page.press("Reset");
    }
    assert.equal(page.host.setup.revision, 5);
});

test("the page says when onboarding is on but not in use, and a right that goes keeps the text", async () => {
    const page = await start({ ...stored, enabled: true, below: true, defaults: enough.slice(1) });
    assert.match(page.ui.text(), /switched on but not in use/);
    await page.press("Remove #general");
    await page.run(() => page.source.update({ ...page.server, can: { manageCommunity: true } }));
    assert.match(page.ui.text(), /You no longer have permission to save these changes/);
    await page.save();
    assert.equal(page.host.sent().length, 0);
});

test("the preview shows the draft as a new member sees it, and sends nothing", async () => {
    const page = await start();
    await page.press(`Delete ${games.title}`);
    await page.press("Preview");
    page.draw();
    const preview = page.ui.find("Preview"), form = () => page.ui.all(({ type }) => type === "form", preview)[0];
    assert.match(page.ui.text(preview), new RegExp("Question 1 of 1.*" + sounds.title.replace("?", "\\?")));
    await page.run(() => form().props.onSubmit({ preventDefault() {} }));
    assert.match(page.ui.text(page.ui.find("Preview")), /You're all set!/);
    await page.run(() => page.ui.all(({ type }) => type === "form", page.ui.find("Preview"))[0].props.onSubmit({ preventDefault() {} }));
    assert.equal(page.ui.find("Preview"), undefined);
    assert.equal(page.host.sent().length, 0);
});

test("the focus goes on to what is next when its button goes", async () => {
    const page = await start(), edit = question => page.ui.all(({ props }) => props["aria-label"]?.startsWith(`Edit ${question.title}`))[0].props["aria-label"];
    const after = async (...names) => { page.focused.length = 0; for (const name of names) await page.press(name); return page.focused.at(-1); };
    assert.equal(await after(edit(sounds)), "Question", "the editor's heading");
    assert.equal(await after("Back to Onboarding Settings"), edit(sounds), "the question that was open");
    await page.press(edit(games));
    assert.equal(await after("Remove answer 1"), "Add answer");
    assert.equal(await after("Remove #general"), "Channels of answer 1: Add Channels");
    await page.press("Back to Onboarding Settings");
    await page.press("Reset");
    assert.equal(await after(`Delete ${games.title}`), edit(sounds), "the next question");
    assert.match(page.status(), /Deleted What do you play\?/);
    await page.press("Reset");
    assert.equal(await after(`Delete ${sounds.title}`), edit(games), "the one before, after the last");
    assert.equal(await after(`Delete ${games.title}`), "Add a Question");
    assert.equal(await after("Remove #welcome"), "Default Channels: Add Channels");
});

test("a text that is too long says so at its own field", async () => {
    const page = await start();
    await page.press(`Edit ${games.title} Asked when joining, required`);
    await page.set("Title of answer 1", "a".repeat(51));
    assert.match(page.ui.text(page.ui.all(({ props }) => props["aria-label"] === "Answer 1")), /Use at most 50 characters/);
    await page.set("Title of answer 1", "a".repeat(50));
    assert.doesNotMatch(page.ui.text(), /Use at most/);
});
