import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { answered, before, categories, channels, createHost, games, number, openCommunity, setup } from "./onboardingFixture.mjs";

// Somebody without questions after joining.
const quiet = { ...setup, questions: setup.questions.map(question => ({ ...question, joining: false })) };

test("the entry above the channels opens the page, and has no heading", () => {
    const ui = createRuntime();
    let list, opened = 0;
    const { bindList, GuildChannels } = ui.load("GuildChannels.tsx", "GuildChannels", { findComponentByCodeLazy: () => "row", Category: () => "HEADING" });
    bindList(function () {
        list = this;
        return this.props.guildChannels.getSections().map((rows, section) => [this.renderSection({ section }), Array.from({ length: rows }, (_, row) => this.renderRow({ section, row }))]);
    });
    ui.render(GuildChannels, {
        ids: { category: key => key }, selected: "", select: assert.fail, channels, categories, listed: new Set(["welcome"]), read: { muted: new Set(), unread: new Set(), pinned: new Set() },
        browse: { label: "Channels & Roles", open: () => opened++, selected: true, waiting: true }
    });
    const rows = ui.all(({ type }) => type === "row");
    assert.deepEqual([rows.map(({ props }) => props.text), ui.text().match(/HEADING/g).length], [["Channels & Roles", "welcome"], 1]);
    rows[0].props.onClick();
    assert.deepEqual([opened, rows[0].props["aria-label"], rows[0].props["aria-current"]], [1, "Channels & Roles, questions to answer", "page"]);
    assert.deepEqual([list.getSectionHeight(0), list.getRowHeight(0, 0), list.getSectionHeight(1), list.getRowHeight(1, 0)], [0, 34, 40, 34]);
});

test("a switch shows or hides a channel or a whole category at once", async () => {
    const host = createHost({ ...answered, answers: [], channels: [number("welcome")] }, quiet), view = await openCommunity(host);
    await view.browse();
    assert.equal(view.shown.title, "Channels & Roles");
    assert.equal(view.shown.list.selected, "", "no channel is open behind the page");
    await view.press("Browse Channels");
    assert.deepEqual(view.switches(), { "Show All Channels": false, "Follow Category": false, welcome: true, general: false, arcade: false, music: false, lounge: false });
    await view.toggle("general");
    await view.toggle("Follow Category", 1);
    await view.toggle("welcome");
    assert.deepEqual(host.own.added, ["general", "arcade", "music"].map(number));
    assert.deepEqual(host.own.removed, [number("welcome")]);
    assert.deepEqual(view.listed(), ["general", "arcade", "music"]);
    await view.toggle("Show All Channels");
    assert.equal(view.listed(), undefined);
    await view.toggle("arcade");
    assert.deepEqual(view.listed(), ["welcome", "general", "music", "lounge"], "only this one goes");
    await view.run(() => view.ui.find("View Channel: arcade").props.onClick());
    assert.equal(view.shown.text, "arcade");
    assert.equal(view.shown.title, "#arcade");
});

test("the button of a voice channel says whether it joins the call", async () => {
    const labels = async more => {
        const view = await openCommunity(createHost({ ...answered, channels: null, all: true }, quiet), { more });
        await view.browse();
        await view.press("Browse Channels");
        return new Set(view.ui.all(({ props }) => /^(?:View Channel|Join Voice): /.test(props["aria-label"] ?? "")).map(({ props }) => props["aria-label"]));
    };
    const voiceChat = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true }, others = ["welcome", "general", "arcade", "music"].map(id => "View Channel: " + id);
    assert.deepEqual([...await labels({ voiceChat })], [...others, "Join Voice: lounge"]);
    assert.deepEqual([...await labels()], [...others, "View Channel: lounge"]);
    const closed = channels.map(one => one.type === "voice" ? { ...one, canConnect: false } : one);
    assert.deepEqual([...await labels({ voiceChat, channels: closed })], [...others, "View Channel: lounge"]);
});

test("a failed change goes back to what the community has, and says so", async () => {
    const host = createHost(answered, quiet), view = await openCommunity(host);
    await view.browse();
    await view.press("Browse Channels");
    host.next = [{ state: "limited", seconds: 2 }];
    await view.toggle("music");
    assert.equal(view.switches().music, false);
    assert.match(view.ui.text(), /Try again in 2 seconds/);
    host.next = [{ state: "unclear" }];
    await view.toggle("music");
    assert.match(view.ui.text(), /Couldn’t confirm the change/);
    await view.toggle("music");
    assert.equal(view.switches().music, true);
    assert.doesNotMatch(view.ui.text(), /Couldn’t confirm/);
});

test("answers can be changed later, and a new one brings back a hidden channel", async () => {
    const host = createHost({ ...answered, removed: [number("music")] }), view = await openCommunity(host);
    await view.browse();
    assert.deepEqual(view.chosen(), ["Arcade"]);
    await view.choose("Chiptunes");
    await view.choose("Nothing");
    assert.deepEqual([host.own.answers.toSorted(), host.own.removed], [["81", "92"], []]);
    assert.deepEqual(view.listed(), ["welcome", "general", "music"]);
});

test("a change that meets one from another window or of the questions keeps both", async () => {
    const free = { ...quiet, questions: setup.questions.map(question => ({ ...question, joining: false, required: false })) };
    const host = createHost({ ...answered, answers: [] }, free), view = await openCommunity(host);
    await view.browse();
    host.own = { ...host.own, answers: ["82"], revision: 2 };
    await view.choose("Arcade");
    assert.deepEqual(host.own.answers.toSorted(), ["82", "91"]);
    // The other window has just chosen the same.
    host.own = { ...host.own, answers: ["81", "82", "91"], revision: 4 };
    await view.choose("Chiptunes");
    assert.deepEqual(host.own.answers.toSorted(), ["81", "82", "91"]);

    await view.press("Browse Channels");
    // An editor made music one of the first channels, and the other window hid it.
    host.setup = { ...free, questions: [], defaults: ["welcome", "music"].map(number), revision: 5 };
    host.own = { ...host.own, answers: [], removed: [number("music")], revision: 6, of: 5 };
    await view.toggle("arcade");
    assert.deepEqual(host.own.removed, [number("music")]);
});

test("a required question keeps one answer, and a member from before answers all required ones first", async () => {
    const many = { ...games, single: false }, second = { ...games, id: "60", title: "And where?", answers: [{ id: "61", title: "Home", channels: [number("general")] }] };
    const host = createHost(answered, { ...setup, questions: [many] }), view = await openCommunity(host);
    await view.browse();
    await view.choose("Arcade");
    assert.match(view.ui.text(), /At least one answer is required/);
    assert.deepEqual([host.sent().length, view.chosen()], [0, ["Arcade"]]);

    const old = createHost(before, { ...setup, questions: [games, second] }), page = await openCommunity(old);
    assert.equal(page.listed(), undefined);
    assert.equal(page.shown.list.browse.waiting, false, "members from before are not asked");
    await page.browse();
    await page.press("Browse Channels");
    await page.toggle("music");
    assert.equal(old.sent().length, 0);
    assert.match(page.ui.text(), /Answer the required questions first/);
    await page.press("Customize");
    await page.choose("Arcade");
    assert.deepEqual([old.sent().length, page.chosen()], [0, ["Arcade"]]);
    await page.choose("Home");
    assert.deepEqual([old.own.answers.toSorted(), old.own.all, page.listed()], [["61", "91"], true, undefined], "answers must not hide what they saw before");
});

test("a notice shows a change of the questions, and switching them off closes the page", async () => {
    const host = createHost(answered), view = await openCommunity(host);
    await view.browse();
    host.setup = { ...setup, revision: 5, questions: [] };
    host.own = { ...answered, of: 5 };
    await view.notice();
    assert.equal(view.shown.title, "Browse Channels");
    assert.equal(view.ui.button("Customize"), undefined);
    host.setup = { ...setup, enabled: false, revision: 6, questions: [], defaults: [] };
    host.own = { ...answered, enabled: false, channels: null, of: 6 };
    await view.notice();
    assert.deepEqual([view.listed(), view.shown.list.browse, view.shown.text], [undefined, undefined, "welcome"]);
});

test("the arrow keys change the tab, and other keys do not", async () => {
    const view = await openCommunity(createHost(answered));
    await view.browse();
    const key = key => view.run(() => view.ui.all(({ props }) => props.role === "tablist")[0].props.onKeyDown({ key, preventDefault() {}, stopPropagation() {}, currentTarget: { querySelector: () => null } }));
    const open = () => view.ui.text(view.ui.all(({ props }) => props.role === "tab" && props["aria-selected"])[0]);
    await key("a");
    assert.equal(open(), "Customize");
    await key("ArrowRight");
    assert.equal(open(), "Browse Channels");
    await key("ArrowLeft");
    assert.equal(open(), "Customize");
});

test("quick clicks add up, and the page shows all of them at once", async () => {
    const host = createHost(answered, quiet), view = await openCommunity(host);
    await view.browse();
    await view.press("Browse Channels");
    let go;
    host.next = [() => new Promise(resolve => { go = resolve; })];
    await view.toggle("music");
    await view.toggle("general");
    assert.deepEqual([view.switches().music, view.switches().general, host.sent().length], [true, true, 1]);
    await view.run(() => go({ state: "conflict" }));
    assert.deepEqual(host.own.added, ["general", "music"].map(number));
    assert.deepEqual([view.switches().music, view.switches().general], [true, true]);
});
