import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
import { answered, categories, channel, channels, createHost, newcomer, openCommunity, setup } from "./onboardingFixture.mjs";

// Somebody without questions after joining.
const quiet = { ...setup, questions: setup.questions.map(question => ({ ...question, joining: false })) };

test("the list shows its own channels, and another one while it is open, mentions the member or has their call or thread", () => {
    const ui = createRuntime();
    let call;
    const { bindList, GuildChannels } = ui.load("GuildChannels.tsx", "GuildChannels", {
        findComponentByCodeLazy: () => "row", Category: ({ name }) => ({ type: "category", props: { name } }), useCallIn: () => call, VoicePeople: () => null
    });
    bindList(function () {
        return this.props.guildChannels.getSections().map((rows, section) => [this.renderSection({ section }), Array.from({ length: rows }, (_, row) => this.renderRow({ section, row }))]);
    });
    const show = change => {
        ui.render(GuildChannels, {
            ids: { category: key => key }, accountId: "1", address: "host.test", selected: "welcome", select: assert.fail, channels, categories, listed: new Set(["welcome", "general"]),
            ...change, read: { muted: new Set(), unread: new Set(["music"]), pinned: new Set(), ...change?.read }
        });
        return ui.all(({ type }) => type === "row" || type === "category").map(({ type, props }) => type === "row" ? props.text : props.name.toUpperCase());
    };
    assert.deepEqual(show(), ["TEXT", "welcome", "general"]);
    assert.deepEqual(show({ selected: "arcade" }), ["TEXT", "welcome", "general", "FUN", "arcade"]);
    assert.deepEqual(show({ read: { mentions: new Map([["music", 1]]) } }), ["TEXT", "welcome", "general", "FUN", "music"]);
    assert.deepEqual(show({ newThreads: new Set(["arcade"]) }), ["TEXT", "welcome", "general", "FUN", "arcade"]);
    call = { place: { channelId: "lounge" }, participants: new Map() };
    assert.deepEqual(show(), ["TEXT", "welcome", "general", "CALLS", "lounge"]);
    call = undefined;
    assert.deepEqual(show({ listed: undefined }), ["TEXT", "welcome", "general", "FUN", "arcade", "music", "CALLS", "lounge", "EMPTY"]);

});

test("a community without the capability asks nothing and shows every channel", async () => {
    const host = createHost(), view = await openCommunity(host, { capability: null });
    assert.equal(host.calls.length, 0);
    assert.deepEqual([view.listed(), view.shown.text], [undefined, "general"]);
});

test("nothing is drawn before the list is known, and a failure shows every channel", async () => {
    const host = createHost(answered);
    let answer;
    host.next = [() => new Promise(resolve => { answer = resolve; })];
    const view = await openCommunity(host);
    assert.equal(view.shown.list, undefined);
    assert.match(view.ui.text(), /Opening community…/);
    await view.run(() => answer({ state: "unclear" }));
    assert.deepEqual([view.listed(), view.shown.text], [undefined, "general"]);
});

test("the community opens in a channel of the list, unless somebody asked for another one", async () => {
    // The first channel of the community is not in the list.
    const view = await openCommunity(createHost({ ...answered, removed: [channel("welcome").number], channels: [channel("arcade").number] }));
    assert.deepEqual(view.listed(), ["arcade"]);
    assert.equal(view.shown.text, "arcade");
    await view.open("music");
    assert.equal(view.shown.text, "music");
    view.state.channels = channels.filter(({ id }) => id !== "music");
    await view.notice();
    assert.equal(view.shown.text, "arcade", "a channel that went must not lead to one outside the list");
    const asked = await openCommunity(createHost(answered), { stubs: { takeChannel: () => "music" } });
    assert.equal(asked.shown.text, "music");
    const called = await openCommunity(createHost(answered), { stubs: { takeReturn: () => "lounge" } });
    assert.equal(called.shown.text, "lounge");
});

test("only a mention marks the community for a channel outside the list", async () => {
    const view = await openCommunity(createHost(answered));
    view.state.unread = new Set(["music"]);
    await view.notice();
    await view.open("welcome");
    assert.deepEqual(view.badges.at(-1).slice(2), [false]);
    view.state.mentions = new Map([["music", 2]]);
    await view.open("arcade");
    assert.deepEqual(view.badges.at(-1).slice(2), [false, 2]);
    view.state.unread = new Set(["arcade"]);
    await view.open("welcome");
    assert.equal(view.badges.at(-1)[2], true);
});

test("without a question after joining, the community learns once that nobody has to be asked", async () => {
    const host = createHost(newcomer, quiet), view = await openCommunity(host);
    assert.deepEqual(host.sent().map(({ action, wishes }) => [action, wishes.answers]), [["answer", []]]);
    assert.equal(host.own.pending, false);
    await view.notice();
    assert.equal(host.sent().length, 1);
    const stuck = createHost(newcomer, quiet);
    stuck.next = [undefined, { state: "invalid" }];
    const other = await openCommunity(stuck);
    stuck.setup = { ...quiet, revision: 5 };
    stuck.own = { ...newcomer, of: 5 };
    await other.notice();
    assert.deepEqual([stuck.sent().length, other.shown.text], [1, "welcome"]);
});

test("whoever makes a channel gets it into their list, and nobody else's appears", async () => {
    let made;
    const host = createHost(answered), view = await openCommunity(host, { stubs: { createSettingsSource: (...args) => { made = args[6]; return { update() {}, end() {}, current: () => ({}) }; } } });
    made("forum");
    view.state.channels = [...channels, channel("forum", { type: "forum" }), channel("secret")];
    await view.notice();
    assert.deepEqual(host.own.added, [channel("forum").number]);
    assert.deepEqual(view.listed(), ["welcome", "arcade", "forum"]);
    await view.notice();
    assert.equal(host.sent().length, 1);
});

test("a new channel is read at once, also without a live notice", async () => {
    const host = createHost({ ...answered, channels: null, all: true }), view = await openCommunity(host);
    const reads = () => host.calls.filter(({ action }) => action === "read").length, first = reads();
    view.state.channels = [...channels, channel("forum", { type: "forum" })];
    await view.run(() => view.shown.list.select(channels[1]));
    assert.equal(reads(), first);
    await view.notice();
    assert.ok(reads() > first);
});

test("a new channel does not answer the questions that its maker left open", async () => {
    let made;
    const optional = { ...setup, questions: setup.questions.map(question => ({ ...question, required: false })) };
    const host = createHost(newcomer, optional), view = await openCommunity(host, { address: "maker.test", stubs: { createSettingsSource: (...args) => { made = args[6]; return { update() {}, end() {}, current: () => ({}) }; } } });
    await view.press("Skip for now");
    made("forum");
    view.state.channels = [...channels, channel("forum", { type: "forum" })];
    await view.notice();
    assert.deepEqual([host.sent().length, host.own.pending], [0, true]);
    host.own = { ...answered, answers: [] };
    await view.notice();
    assert.deepEqual(host.own.added, [channel("forum").number], "it comes with the answers");
});

test("a window that is shown again reads what was chosen in another one", async () => {
    const shown = [], host = createHost(answered), view = await openCommunity(host, { stubs: { refreshWhenShown: run => { shown.push(run); return () => {}; } } });
    host.own = { ...answered, revision: 2, added: [channel("music").number], channels: [...answered.channels, channel("music").number] };
    await view.run(() => shown.forEach(run => run()));
    assert.deepEqual(view.listed(), ["welcome", "arcade", "music"]);
});

test("unsent answers go with their account and community", () => {
    const places = [{ accountId: "1", address: "a.test" }, { accountId: "1", address: "b.test" }, { accountId: "2", address: "a.test" }], dropped = [];
    const nothing = () => {};
    const { keepOnlyAccount, forgetCommunity } = createRuntime().load("memberLifetime.ts", "", {
        membership: undefined, voice: undefined, dropDrafts: nothing, keepIconsOf: nothing, keepInvitesOf: nothing, forgetInvite: nothing, keepUnreadBadgesOf: nothing, forgetUnreadBadges: nothing,
        keepAlertsOf: nothing, dropAlerts: nothing, dropStarted: match => dropped.push(places.map(match))
    });
    keepOnlyAccount("1");
    void forgetCommunity("a.test");
    assert.deepEqual(dropped, [[false, false, true], [true, false, true]]);
});
