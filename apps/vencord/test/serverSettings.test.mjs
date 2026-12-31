import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";

import { native, address, origin, id, first, alice, aliceVisit, fixture } from "./desktopFixture.mjs";
// Its resolver hooks must not overlap with the fixture's.
const { createRuntime } = await import("./componentRuntime.mjs");

const stored = { revision: 4, name: "Retro Games", description: "Classic games", direct: true };
const manager = { name: stored.name, can: { manageCommunity: true } };
const NAME = "Server name", DESCRIPTION = "Description", INVITE = "Require an invite to join";

// The real window, opened as the menu opens it. The test supplies the session's
// two calls and stands in for Discord's modal, which owns Escape.
async function open({ read, save, sections, loaded } = {}, server = manager) {
    const focused = [], active = { field: false };
    const ui = createRuntime({
        globals: { document: { get activeElement() { return { matches: list => active.field && list.includes("input") }; } } },
        commit(tree, all) {
            for (const node of all(({ props }) => props.ref && !props.ref.current)) {
                node.props.ref.current = { focus: () => focused.push(node.props.className) };
            }
        }
    });
    const saves = [], closed = [], reloads = [], opened = [];
    const host = { ...stored };
    const { openSettings, createSettingsSource } = ui.load("SettingsScreen.tsx", "", {
        FormSwitch: ({ title, description, value, disabled, onChange }) =>
            ({ type: "switch", props: { "aria-label": title, value, disabled, onChange, children: description } }),
        Modal: ({ title, subtitle, onClose, children }) =>
            [title, " ", subtitle, { type: "button", props: { "aria-label": "Close", onClick: onClose } }, children],
        openModal: (render, options) => opened.push({ render, options }),
        ...sections && { settingsSections: sections }
    });
    loaded?.(ui);
    const source = createSettingsSource({
        readSettings: async () => read ? read({ ...host }) : { ...host },
        async saveSettings({ revision, ...from }, values, requestId) {
            saves.push({ revision, from, values: { ...values }, requestId });
            const answer = save ? await save(saves.length) : { state: "saved", revision: revision + 1 };
            if (answer.state === "saved") Object.assign(host, values, { revision: answer.revision });
            return answer;
        }
    }, server, () => reloads.push(true));
    openSettings(source);
    const [{ render, options }] = opened;
    ui.render(() => render({ onClose: () => closed.push(true) }), {});
    await ui.settle();
    const act = async run => { run(); await ui.settle(); };
    return {
        ui, saves, closed, reloads, host, focused, active, act,
        value: label => ui.find(label)?.props.value,
        type: (label, value) => act(() => ui.find(label).props.onChange(value)),
        submit: () => act(() => ui.all(node => node.type === "form")[0].props.onSubmit({ preventDefault() {} })),
        press: label => act(() => ui.button(label).props.onClick()),
        // Discord calls this for Escape and for a click outside.
        escape: () => act(() => options.onCloseRequest()),
        close: () => act(() => ui.find("Close").props.onClick()),
        directory: next => act(() => source.update(next)),
        end: () => act(() => source.end()),
        bar: () => ui.find("Unsaved changes"),
        status: () => ui.text(ui.all(({ props }) => props.role === "status")[0]),
        alert: () => ui.text(ui.all(({ type, props }) => type === "span" && props.role === "alert")[0] ?? ""),
        help: label => ui.all(node => node.props.id === ui.find(label).props["aria-describedby"])[0],
        saveButton: () => ui.all(node => node.type === "button" && node.props.type === "submit")[0]
    };
}

test("the settings load, and the bar appears only while something is changed", async () => {
    const screen = await open();
    assert.match(screen.ui.text().replace(/\s+/g, " "), /Server settings Retro Games/);
    assert.deepEqual([NAME, DESCRIPTION, INVITE].map(screen.value), ["Retro Games", "Classic games", false]);
    assert.equal(screen.bar(), undefined);

    await screen.type(NAME, "Arcade");
    assert.match(screen.ui.text(screen.bar()), /you have unsaved changes/);
    // Spaces at the ends are not a change, because they are never saved.
    await screen.type(NAME, " Retro Games ");
    assert.equal(screen.bar(), undefined);
    await screen.type(NAME, "Arcade");
    await screen.press("Reset");
    assert.equal(screen.value(NAME), "Retro Games");
    assert.equal(screen.bar(), undefined);
    await screen.submit();
    assert.deepEqual(screen.saves, []);
});

test("a save sends all values at the revision that was read, then the next one", async () => {
    const screen = await open();
    await screen.type(NAME, " Arcade 🎮 ");
    await screen.type(DESCRIPTION, " ");
    await screen.type(INVITE, true);
    await screen.submit();
    assert.deepEqual(screen.saves.map(({ requestId: _id, ...rest }) => rest),
        [{ revision: 4, from: { name: "Retro Games", description: "Classic games", direct: true }, values: { name: "Arcade 🎮", description: null, direct: false } }]);
    assert.equal(screen.status(), "Saved.");
    assert.equal(screen.value(NAME), "Arcade 🎮");
    assert.equal(screen.bar(), undefined);
    assert.equal(screen.reloads.length, 1);
    await screen.type(NAME, "Second");
    await screen.submit();
    assert.equal(screen.saves[1].revision, 5);
    assert.deepEqual(screen.saves[1].from, screen.saves[0].values);
    assert.notEqual(screen.saves[1].requestId, screen.saves[0].requestId);
});

test("every result is announced and takes the focus, from the first one on", async () => {
    const screen = await open();
    // The region is there, empty, before anything is said in it.
    assert.equal(screen.status(), "");
    assert.deepEqual(screen.focused, []);
    await screen.type(NAME, "Arcade");
    // Before the button disappears, and with the result.
    screen.ui.button("Reset").props.onClick();
    assert.deepEqual(screen.focused, ["ic-settings-status"]);
    await screen.ui.settle();
    assert.equal(screen.status(), "Your changes were undone.");
    const before = screen.focused.length;
    await screen.type(NAME, "Arcade");
    await screen.submit();
    assert.equal(screen.focused.length, before + 1);
    // Someone who is typing keeps the focus. The region announces the result.
    screen.active.field = true;
    await screen.type(NAME, "Arcade 2");
    await screen.submit();
    assert.equal(screen.status(), "Saved.");
    assert.equal(screen.focused.length, before + 1);
});

test("a space typed at the end while a save runs stays", async () => {
    const waiting = Promise.withResolvers();
    const screen = await open({ save: () => waiting.promise });
    await screen.type(NAME, "Arcade ");
    await screen.type(DESCRIPTION, "Old ");
    await screen.submit();
    await screen.type(DESCRIPTION, "Old  ");
    await screen.act(() => waiting.resolve({ state: "saved", revision: 5 }));
    assert.deepEqual([NAME, DESCRIPTION].map(screen.value), ["Arcade", "Old  "]);
    assert.equal(screen.bar(), undefined);
});

for (const [outcome, answer] of [["saved", { state: "saved", revision: 5 }], ["refused by a conflict", { state: "conflict" }]]) {
    test("text typed while a save runs is kept when it is " + outcome, async () => {
        const waiting = Promise.withResolvers();
        const screen = await open({ save: () => waiting.promise });
        await screen.type(NAME, "Arcade");
        await screen.submit();
        await screen.type(DESCRIPTION, "Typed meanwhile");
        // A second Enter must not send anything while the first save runs.
        await screen.submit();
        assert.equal(screen.saves.length, 1);
        if (answer.state === "conflict") Object.assign(screen.host, { revision: 6, direct: false });
        await screen.act(() => waiting.resolve(answer));
        assert.deepEqual([NAME, DESCRIPTION].map(screen.value), ["Arcade", "Typed meanwhile"]);
        assert.ok(screen.bar());
        await screen.submit();
        const { revision, values } = screen.saves[1];
        assert.deepEqual([revision, values.name, values.description],
            [answer.state === "saved" ? 5 : 6, "Arcade", "Typed meanwhile"]);
    });
}

test("text that the host refuses is explained and cannot be saved", async () => {
    const screen = await open();
    for (const [label, value, problem] of [
        [NAME, " ", /Enter a name/],
        [NAME, "x".repeat(101), /at most 100 characters/],
        [NAME, "🎮".repeat(51), /An emoji counts as two/],
        [NAME, "Re\u202etro", /Remove invisible characters/],
        [NAME, "Re\u200btro", /Remove invisible characters/],
        [NAME, "\u2800", /at least one visible character/],
        [DESCRIPTION, "x".repeat(161), /at most 160 characters/]
    ]) {
        await screen.type(label, value);
        assert.equal(screen.ui.find(label).props["aria-invalid"], true, value);
        assert.match(screen.ui.text(screen.help(label)), problem);
        assert.equal(screen.saveButton().props.disabled, true);
        await screen.submit();
        await screen.press("Reset");
    }
    assert.deepEqual(screen.saves, []);
});

test("a stored name that may not be saved any more is named as the problem", async () => {
    const screen = await open({ read: settings => ({ ...settings, name: "Re\u200btro" }) });
    await screen.type(DESCRIPTION, "New text");
    assert.match(screen.ui.text(screen.help(NAME)), /Remove invisible characters/);
    assert.doesNotMatch(screen.ui.text(screen.help(DESCRIPTION)), /Remove/);
    assert.equal(screen.saveButton().props.disabled, true);
    await screen.type(NAME, "Retro");
    await screen.submit();
    assert.equal(screen.saves.length, 1);
});

test("Escape, a click outside and the close button wait for unsaved changes", async () => {
    const screen = await open();
    await screen.type(NAME, "Arcade");
    assert.equal(screen.alert(), "");
    const moves = [];
    for (const leave of [screen.escape, screen.close, screen.escape]) {
        await leave();
        assert.deepEqual(screen.closed, []);
        assert.match(screen.alert(), /Save or reset your changes first/);
        moves.push(screen.bar().props["data-held"]);
    }
    // Each attempt starts the movement again, on the same bar.
    assert.deepEqual(moves, ["odd", "even", "odd"]);
    await screen.press("Reset");
    await screen.escape();
    assert.equal(screen.closed.length, 1);
});

test("the window does not close while a save runs, and says why", async () => {
    const waiting = Promise.withResolvers();
    const screen = await open({ save: () => waiting.promise });
    await screen.type(NAME, "Arcade");
    await screen.submit();
    await screen.escape();
    assert.deepEqual(screen.closed, []);
    assert.match(screen.alert(), /Still saving/);
    // Also when the old text is back in the field, so that nothing looks changed.
    await screen.type(NAME, "Retro Games");
    await screen.escape();
    assert.deepEqual(screen.closed, []);
    await screen.act(() => waiting.resolve({ state: "saved", revision: 5 }));
    // The old name was typed after the save, so it is a new change.
    assert.equal(screen.value(NAME), "Retro Games");
    await screen.press("Reset");
    assert.equal(screen.value(NAME), "Arcade");
    await screen.escape();
    assert.equal(screen.closed.length, 1);
});

test("a page that loses its right during a save stays until the answer, and the window still closes", async () => {
    for (const answer of [{ state: "denied" }, { state: "saved", revision: 5 }]) {
        const waiting = Promise.withResolvers();
        const screen = await open({ save: () => waiting.promise });
        await screen.type(NAME, "Arcade");
        await screen.submit();
        await screen.type(NAME, "Retro Games");
        await screen.directory({ name: "Retro Games", can: {} });
        assert.equal(screen.value(NAME), "Retro Games");
        await screen.act(() => waiting.resolve(answer));
        if (answer.state === "saved") await screen.press("Reset");
        await screen.escape();
        assert.equal(screen.closed.length, 1, answer.state);
    }
});

test("a dirty overview keeps its text and blocks saving as soon as the right is lost", async () => {
    const screen = await open();
    await screen.type(NAME, "Unsaved arcade");
    await screen.type(DESCRIPTION, "Keep this description");
    await screen.directory({ ...manager, can: {} });
    assert.equal(screen.saveButton().props.disabled, true);
    assert.match(screen.alert(), /You no longer have permission to save these changes/);
    assert.deepEqual([NAME, DESCRIPTION].map(screen.value), ["Unsaved arcade", "Keep this description"]);
    assert.equal(screen.ui.find(NAME).props.readOnly, true);
    await screen.submit();
    assert.deepEqual(screen.saves, []);
    await screen.directory(manager);
    assert.equal(screen.saveButton().props.disabled, false);
    await screen.submit();
    assert.equal(screen.saves.length, 1);
});

test("a page stays while it saves, and one that disappears never holds the window", async () => {
    let shown = true;
    const page = ({ guard }) => shown ? { type: Form, props: { guard, status: { focus: 0 }, dirty: false, saving: true } } : "Gone";
    let Form;
    const screen = await open({
        sections: [{ id: "one", label: "One", page, offered: server => server.one }],
        loaded: ui => { Form = ui.load("SettingsParts.tsx", "SettingsForm").SettingsForm; }
    }, { name: "Retro Games", one: true });
    await screen.directory({ name: "Arcade" });
    await screen.escape();
    assert.deepEqual(screen.closed, []);
    assert.match(screen.alert(), /Still saving/);
    shown = false;
    await screen.directory({ name: "Retro Games", one: true });
    assert.match(screen.ui.text(), /Gone/);
    await screen.escape();
    assert.equal(screen.closed.length, 1);
});

test("after a conflict my edits stay, the others are taken over and a double edit is shown", async () => {
    let answer = { state: "conflict" };
    const screen = await open({ save: () => answer });
    await screen.type(NAME, "Mine");
    // A space at the end is not an edit, so their text replaces it.
    await screen.type(DESCRIPTION, "Classic games ");
    Object.assign(screen.host, { revision: 7, name: "Theirs", description: "New text", direct: false });
    await screen.submit();
    assert.match(screen.status(), /Someone else changed the name, the description, and who can join first\. Your changes were not saved/);
    assert.deepEqual([NAME, DESCRIPTION, INVITE].map(screen.value), ["Mine", "New text", true]);
    assert.match(screen.ui.text(screen.help(NAME)), /Someone else changed this to: Theirs/);
    assert.equal(screen.ui.text(screen.ui.all(({ type }) => type === "bdi").at(-1)), "Theirs");
    assert.doesNotMatch(screen.ui.text(screen.help(DESCRIPTION)), /Someone else/);
    // The rest of the client learns of their change too.
    assert.equal(screen.reloads.length, 1);

    answer = { state: "saved", revision: 8 };
    await screen.submit();
    assert.deepEqual([screen.saves[1].revision, screen.saves[1].values],
        [7, { name: "Mine", description: "New text", direct: false }]);
    assert.notEqual(screen.saves[1].requestId, screen.saves[0].requestId);
    assert.doesNotMatch(screen.ui.text(), /Someone else/);
});

test("a conflict over the same change leaves nothing to save", async () => {
    const screen = await open({ save: () => ({ state: "conflict" }) });
    await screen.type(NAME, "Arcade");
    Object.assign(screen.host, { revision: 5, name: "Arcade" });
    await screen.submit();
    assert.match(screen.status(), /Someone else changed the name first\. Nothing of yours is left to save/);
    assert.equal(screen.bar(), undefined);
});

test("a conflict over values that were changed and changed back still says what happened", async () => {
    const screen = await open({ save: () => ({ state: "conflict" }) });
    await screen.type(NAME, "Arcade");
    screen.host.revision = 6;
    await screen.submit();
    assert.match(screen.status(), /^Someone else saved these settings first\. Your changes were not saved and are still here/);
});

test("a conflict whose new values cannot be loaded keeps the edits and says so", async () => {
    let online = true;
    const screen = await open({
        read: settings => { if (!online) throw new Error("offline"); return settings; },
        save: () => { online = false; return { state: "conflict" }; }
    });
    await screen.type(NAME, "Mine");
    await screen.submit();
    assert.match(screen.status(), /new ones couldn’t be loaded\. Your changes were not saved and are still here/);
    assert.equal(screen.value(NAME), "Mine");
    assert.ok(screen.bar());
});

test("an unknown outcome is asked again with the same request", async () => {
    const screen = await open({ save: count => count < 2 ? { state: "indeterminate" } : { state: "saved", revision: 5 } });
    await screen.type(NAME, "Arcade");
    await screen.submit();
    assert.match(screen.status(), /Couldn’t confirm whether your changes were saved/);
    assert.ok(screen.bar());
    await screen.submit();
    assert.equal(screen.saves[0].requestId, screen.saves[1].requestId);
    assert.equal(screen.status(), "Saved.");
});

for (const arrived of [true, false]) {
    // The host saved "Arcade" or never got it, and the answer was lost either way.
    const lost = async () => {
        const screen = await open({ save: count => count === 1 ? { state: "indeterminate" } : { state: "saved", revision: arrived ? 6 : 5 } });
        await screen.type(NAME, "Arcade");
        await screen.submit();
        if (arrived) Object.assign(screen.host, { revision: 5, name: "Arcade" });
        return screen;
    };
    const what = arrived ? "a save that arrived" : "a save that never arrived";

    test("Reset after the lost answer to " + what + " shows what the community has", async () => {
        const screen = await lost();
        await screen.press("Reset");
        assert.equal(screen.value(NAME), arrived ? "Arcade" : "Retro Games");
        assert.match(screen.status(), arrived ? /settings that the community has now/ : /Your changes were undone/);
        assert.equal(screen.bar(), undefined);
    });

    test("the old text after the lost answer to " + what + " still counts as unsaved", async () => {
        const screen = await lost();
        await screen.type(NAME, "Retro Games");
        await screen.escape();
        assert.deepEqual(screen.closed, []);
        await screen.submit();
        // Saved again only if the host really has the other name.
        assert.deepEqual(screen.saves.slice(1).map(({ revision, values }) => [revision, values.name]), arrived ? [[5, "Retro Games"]] : []);
        assert.equal(screen.host.name, "Retro Games");
        assert.match(screen.status(), arrived ? /^Saved\.$/ : /settings that the community has now/);
        await screen.escape();
        assert.equal(screen.closed.length, 1);
    });

    test("another edit after the lost answer to " + what + " blames nobody", async () => {
        const screen = await lost();
        await screen.type(NAME, "Arcade 2");
        await screen.submit();
        assert.equal(screen.status(), "Saved.");
        assert.doesNotMatch(screen.ui.text(), /Someone else/);
        assert.deepEqual([screen.saves[1].revision, screen.saves[1].values.name], [arrived ? 5 : 4, "Arcade 2"]);
        assert.notEqual(screen.saves[1].requestId, screen.saves[0].requestId);
    });
}

test("after a lost answer, a change that an operator made in the database is not undone", async () => {
    const screen = await open({ save: () => ({ state: "indeterminate" }) });
    await screen.type(NAME, "Arcade");
    await screen.submit();
    // Closed without raising the revision.
    screen.host.direct = false;
    await screen.type(NAME, "Arcade 2");
    await screen.submit();
    assert.equal(screen.saves.length, 1);
    assert.match(screen.status(), /Someone else changed who can join first/);
    assert.deepEqual([NAME, INVITE].map(screen.value), ["Arcade 2", true]);
});

test("losing the right or the session keeps the text to copy and lets the window close", async () => {
    for (const [state, message] of [["denied", /no longer change these settings, so this was not saved/], ["unauthorized", /session has ended/]]) {
        const screen = await open({ save: () => ({ state }) });
        await screen.type(NAME, "Arcade");
        await screen.submit();
        assert.match(screen.status(), message);
        await screen.directory({ name: "Retro Games", can: {} });
        assert.equal(screen.value(NAME), "Arcade");
        assert.equal(screen.ui.find(NAME).props.readOnly, true);
        assert.equal(screen.bar(), undefined);
        await screen.escape();
        assert.equal(screen.closed.length, 1);
    }
    const refused = await open({ read: () => undefined });
    assert.match(refused.status(), /no longer change these settings/);
    assert.equal(refused.ui.find(NAME), undefined);
    assert.equal(refused.ui.button("Try again"), undefined);
});

test("the end of the visit is said once, and nothing can be tried again", async () => {
    const screen = await open();
    await screen.type(NAME, "Arcade");
    await screen.end();
    assert.match(screen.ui.text(), /Your session here has ended/);
    assert.equal(screen.value(NAME), "Arcade");
    assert.equal(screen.bar(), undefined);
    await screen.submit();
    assert.deepEqual(screen.saves, []);
    await screen.escape();
    assert.equal(screen.closed.length, 1);
    const offline = await open({ read: () => { throw new Error("offline"); } });
    assert.ok(offline.ui.button("Try again"));
    await offline.end();
    assert.equal(offline.ui.button("Try again"), undefined);
});

test("settings that did not load can be loaded again", async () => {
    let online = false;
    const screen = await open({ read: settings => { if (!online) throw new Error("offline"); return settings; } });
    assert.match(screen.status(), /Couldn’t load the settings/);
    online = true;
    await screen.press("Try again");
    assert.equal(screen.value(NAME), "Retro Games");
    assert.equal(screen.status(), "");
});

test("too many saves keep the edits and name the wait", async () => {
    const screen = await open({ save: () => ({ state: "limited", seconds: 7 }) });
    await screen.type(NAME, "Arcade");
    await screen.submit();
    assert.match(screen.status(), /Try again in 7 seconds/);
    assert.equal(screen.value(NAME), "Arcade");
    assert.ok(screen.bar());
});

test("an answer that comes after the window has closed is ignored", async () => {
    const waiting = Promise.withResolvers();
    const screen = await open({ save: () => waiting.promise });
    await screen.type(NAME, "Arcade");
    await screen.submit();
    screen.ui.render(() => null, {});
    await screen.act(() => waiting.resolve({ state: "saved", revision: 5 }));
    assert.deepEqual(screen.reloads, []);
});

test("the bar moves only for people who did not ask for less motion", () => {
    const css = readFileSync(new URL("../plugin/community.css", import.meta.url), "utf8");
    const allowed = /@media \(prefers-reduced-motion: no-preference\) \{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g;
    assert.match(css.match(allowed).join(""), /animation: ic-settings/);
    assert.doesNotMatch(css.replace(allowed, ""), /animation: ic-settings/);
});

const right = (name, allowed) => ({ id: name, label: name, page: () => "The page " + name, offered: allowed });

test("the window lists only the sections of this member, and follows a change of their rights", async () => {
    const sections = [right("One", server => server.one), right("Two", server => server.two)];
    const screen = await open({ sections }, { name: "Retro Games", one: true, two: true });
    const listed = () => screen.ui.all(node => node.type === "nav").flatMap(nav => nav.children.flat()).map(node => screen.ui.text(node));
    assert.deepEqual(listed(), ["One", "Two"]);
    const marked = () => screen.ui.all(({ props }) => props["aria-current"] === "page").map(node => screen.ui.text(node));
    assert.match(screen.ui.text(), /The page One/);
    assert.deepEqual(marked(), ["One"]);
    await screen.press("Two");
    assert.deepEqual(marked(), ["Two"]);
    assert.match(screen.ui.text(), /The page Two/);
    await screen.directory({ name: "Arcade", one: true });
    assert.match(screen.ui.text().replace(/\s+/g, " "), /Server settings Arcade.*The page One/);
    // One section needs no list.
    assert.deepEqual(listed(), []);
    await screen.directory({ name: "Arcade" });
    assert.match(screen.ui.text(), /no longer change these settings/);
});

test("another section opens only after unsaved changes are saved or reset", async () => {
    let Overview;
    const screen = await open({
        loaded: ui => { Overview = ui.load("CommunityOverview.tsx", "", { FormSwitch: () => null }).CommunityOverview; },
        sections: [
            { id: "overview", label: "Overview page", offered: () => true, page: props => ({ type: Overview, props }) },
            right("Two", () => true)
        ]
    });
    await screen.type(NAME, "Mine");
    await screen.press("Two");
    assert.equal(screen.value(NAME), "Mine");
    assert.match(screen.alert(), /Save or reset your changes first/);
    await screen.press("Reset");
    await screen.press("Two");
    assert.match(screen.ui.text(), /The page Two/);
    // The new page starts without a warning, and nothing holds the window.
    await screen.escape();
    assert.equal(screen.closed.length, 1);
});

test("a page that a menu asked for opens once, not again on the way back", async () => {
    const ui = createRuntime(), asked = [];
    let modal;
    const { openSettings, createSettingsSource } = ui.load("SettingsScreen.tsx", "", {
        Modal: ({ children }) => children, openModal: render => { modal = render; },
        settingsSections: ["one", "two"].map(id => ({ id, label: id, offered: () => true, page: ({ target }) => { asked.push([id, target?.action]); return null; } }))
    });
    openSettings(createSettingsSource({}, { name: "Retro" }, () => {}), "two", { action: "delete", id: "chess" });
    ui.render(() => modal({ onClose() {} }), {});
    await ui.settle();
    assert.deepEqual(asked.at(-1), ["two", "delete"]);
    for (const [section, action] of [["one", undefined], ["two", undefined]]) {
        ui.button(section).props.onClick();
        await ui.settle();
        assert.deepEqual(asked.at(-1), [section, action]);
    }
});

test("unsaved changes keep the section, also when its right has gone", async () => {
    const screen = await open();
    await screen.type(NAME, "Mine");
    await screen.directory({ name: "Retro Games", can: { manageCommunity: false } });
    assert.equal(screen.value(NAME), "Mine");
    await screen.press("Reset");
    await screen.directory({ name: "Arcade", can: { manageCommunity: false } });
    assert.equal(screen.ui.find(NAME), undefined);
});

test("only a member who may change the settings is offered them, until that or the visit ends", async () => {
    let allowed = true, channels = false, name = "Retro Games";
    const notices = [], renamed = [], opened = [], managed = [];
    const notice = () => new Promise(resolve => notices.push(resolve));
    const directory = async () => ({
        id, origin, name, domain: first.domain, memberId: alice, catalogRevision: 1, membership: { version: 1, direct: true },
        channels: [{ id: "general", name: "general", category: "Text", topic: "", type: "text" }],
        members: [{ id: alice, name: "Member", role: "Members", color: "#C0C5CE" }], can: { manageCommunity: allowed, manageChannels: channels }
    });
    const ui = createRuntime();
    const settings = ui.load("SettingsScreen.tsx", "", { openModal: render => opened.push(render) });
    const { Session } = ui.load("Community.tsx", "Session", {
        api: { community: directory, history: async () => [] },
        directoryLive: { watchDirectory: notice, nextDirectoryUpdate: notice, unwatchDirectory() {} },
        createSettingsSource: settings.createSettingsSource, offerSettings: settings.offerSettings,
        GuildSidebar: ({ list }) => list ?? null, GuildChannels: ({ manage }) => { managed.push(!!manage); return null; },
        Conversation: () => null
    });
    const session = {
        visit: aliceVisit, memberId: alice, id, origin, domain: first.domain, check() {}, disconnect: assert.fail,
        renamed: next => renamed.push(next)
    };
    const show = () => ui.render(Session, { reads: new Map(), address, accountId: "101", session, sidebar: {} });
    show();
    await ui.settle();
    settings.settingsFor(address)();
    assert.equal(opened.length, 1);
    const { source } = opened[0]({}).props;
    allowed = false;
    name = "Arcade";
    notices.pop()("refresh");
    await ui.settle();
    assert.equal(settings.settingsFor(address), undefined);
    assert.deepEqual(renamed, ["Retro Games", "Arcade"]);
    assert.deepEqual([...new Set(managed)], [false]);
    allowed = channels = true;
    notices.pop()("refresh");
    await ui.settle();
    // The channel menus have a right of their own.
    assert.equal(managed.at(-1), true);
    assert.ok(settings.settingsFor(address));
    assert.equal(source.ended(), false);
    ui.render(() => null, {});
    assert.equal(settings.settingsFor(address), undefined);
    // An open window learns that the visit is over.
    assert.equal(source.ended(), true);
});

test("the desktop client reads and saves through its own session", async t => {
    const state = fixture(t, {});
    const event = { sender: new EventEmitter() };
    t.after(() => event.sender.emit("destroyed"));
    const settled = async () => {
        let status;
        do {
            await new Promise(resolve => setImmediate(resolve));
            status = await native.status(event, aliceVisit);
        } while (status.state === "pending");
    };
    await native.observe(event, aliceVisit, "101", address);
    await assert.rejects(native.readSettings(event, aliceVisit), /No member session/);
    assert.deepEqual(await native.saveSettings(event, aliceVisit, stored, stored, "r"), { state: "unauthorized" });
    await native.signIn(event, aliceVisit, origin, id);
    await settled();
    await native.join(event, aliceVisit, origin, id);
    await settled();

    // A channel that is gone is an answer, not a broken connection.
    assert.equal(await native.readChannel(event, aliceVisit, "nowhere"), undefined);
    const renamed = { action: "update", id: "nowhere", changes: { name: { from: "a", to: "b" } } };
    assert.deepEqual(await native.changeChannel(event, aliceVisit, renamed, "r"), { state: "missing" });
    const read = await native.readSettings(event, aliceVisit);
    assert.deepEqual(read, { revision: 0, name: first.name, description: state.metadata.branding.description, direct: true });
    const change = { name: "Arcade", description: null, direct: false };
    assert.deepEqual(await native.saveSettings(event, aliceVisit, read, change, "one"), { state: "saved", revision: 1 });
    assert.equal((await native.community(event, address, aliceVisit)).name, "Arcade");
    assert.deepEqual(await native.saveSettings(event, aliceVisit, read, change, "two"), { state: "conflict" });
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});
