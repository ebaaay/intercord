import assert from "node:assert/strict";
import test from "node:test";

import { answered, before, channels, createHost, games, newcomer, openCommunity, setup, sounds } from "./onboardingFixture.mjs";

const heading = ({ ui }) => ui.text(ui.all(({ type }) => type === "h2"));
const submit = view => view.run(() => view.ui.all(({ type }) => type === "form")[0].props.onSubmit({ preventDefault() {} }));
const kinds = ({ ui }) => ui.all(({ type }) => type === "input").map(({ props }) => props.type);
const channelsShown = ({ ui }) => ui.all(({ type }) => type === "li").map(node => ui.text(node));
// Each test has an address of its own, because started answers outlive a view.
let next = 0;
const join = (host, more) => openCommunity(host, { address: `join-${next++}.test`, ...more });

test("somebody who joins gets the questions one after the other, can go back, and then sees their channels", async () => {
    const host = createHost(), view = await join(host);
    assert.equal(heading(view), games.title);
    assert.match(view.ui.text(), /Retro · Question 1 of 2/);
    assert.match(view.ui.text(), /Select one · Required/);
    const types = kinds(view);
    assert.deepEqual([view.shown.list, view.shown.text], [undefined, undefined], "nothing of the community is read behind the questions");
    await submit(view);
    assert.match(view.ui.text(), /This is a required question\./);
    assert.equal(heading(view), games.title);
    await view.choose("Nothing");
    await view.choose("Arcade");
    assert.deepEqual(view.chosen(), ["Arcade"], "one answer replaces the other");
    assert.doesNotMatch(view.ui.text(), /This is a required question\./);
    await submit(view);
    assert.equal(heading(view), sounds.title);
    assert.ok(view.ui.button("Skip"), "an optional question can be skipped");
    assert.deepEqual([...types, ...kinds(view)], ["radio", "radio", "checkbox", "checkbox"]);
    await view.choose("Chiptunes");
    await view.choose("People");
    assert.deepEqual(view.chosen(), ["Chiptunes", "People"]);
    await view.press("Back");
    assert.deepEqual([heading(view), view.chosen()], [games.title, ["Arcade"]]);
    await submit(view);
    await view.choose("People");
    await submit(view);
    assert.equal(heading(view), "You're all set!");
    assert.deepEqual(channelsShown(view), ["#welcome", "#arcade", "#music"]);
    assert.equal(host.sent().length, 0, "nothing is sent before the end");
    await submit(view);
    assert.deepEqual(host.sent().map(({ wishes }) => wishes), [{ answers: ["91", "81"], added: [], removed: [], all: false }]);
    assert.deepEqual([view.listed(), view.shown.text, view.shown.list.browse.waiting], [["welcome", "arcade", "music"], "welcome", false]);
});

test("the questions can be left and continued, and a member who comes back later finds their answers", async () => {
    const host = createHost(), address = "left.test", view = await openCommunity(host, { address });
    await view.choose("Arcade");
    await submit(view);
    await view.press("Skip for now");
    assert.deepEqual([view.listed(), view.shown.text, view.shown.list.browse.waiting], [["welcome"], "welcome", true]);
    await view.browse();
    await view.press("Continue");
    assert.equal(heading(view), sounds.title, "it goes on where they left");
    await view.press("Skip for now");

    const again = await openCommunity(host, { address });
    // Each loaded view has its own memory in these tests, so this is a new start of the app.
    assert.equal(heading(again), games.title);
    assert.equal(host.sent().length, 0);
});

test("a failure keeps the answers, and the community can be entered anyway", async () => {
    const host = createHost(), view = await join(host);
    await view.choose("Arcade");
    await submit(view);
    await submit(view);
    host.next = [{ state: "limited", seconds: 1 }];
    await submit(view);
    assert.match(view.ui.text(), /Try again in 1 second\./);
    host.next = [{ state: "unclear" }, { state: "unclear" }];
    await submit(view);
    assert.match(view.ui.text(), /Couldn’t confirm/);
    await submit(view);
    assert.deepEqual(view.listed(), ["welcome", "arcade"]);

    const stuck = createHost(), other = await join(stuck);
    stuck.onboarding = async () => ({ state: "unclear" });
    await other.choose("Arcade");
    await submit(other);
    await submit(other);
    await submit(other);
    await other.press("Skip for now");
    assert.equal(other.shown.text, "welcome");
});

test("a changed question is asked again, and one that is gone counts no more", async () => {
    const host = createHost(), view = await join(host);
    await view.choose("Arcade");
    await submit(view);
    await view.choose("Chiptunes");
    await submit(view);
    host.setup = { ...setup, revision: 5, questions: [{ ...games, answers: [games.answers[1]] }, sounds] };
    host.own = { ...newcomer, of: 5 };
    await view.notice();
    assert.deepEqual([heading(view), view.chosen()], [games.title, []]);
    await view.choose("Nothing");
    await submit(view);
    assert.deepEqual(view.chosen(), ["Chiptunes"]);
    await submit(view);
    await submit(view);
    assert.deepEqual(host.own.answers, ["81", "92"]);

    const off = createHost(), closing = await join(off);
    off.setup = { ...setup, enabled: false, revision: 5, questions: [], defaults: [] };
    off.own = { ...newcomer, enabled: false, pending: false, channels: null, of: 5 };
    await closing.notice();
    assert.deepEqual([closing.ui.all(({ type }) => type === "form").length, closing.listed(), closing.shown.text], [0, undefined, "welcome"]);
});

test("an answer that was saved before its reply got lost is not asked for again", async () => {
    const host = createHost(), view = await join(host);
    await view.choose("Arcade");
    await submit(view);
    await submit(view);
    host.next = [() => { host.own = answered; return { state: "unclear" }; }];
    await submit(view);
    assert.deepEqual([view.listed(), view.shown.text], [["welcome", "arcade"], "welcome"]);
});

test("members from before and those who have answered are not interrupted", async () => {
    for (const own of [before, answered]) {
        const view = await join(createHost(own));
        assert.equal(view.ui.all(({ type }) => type === "form").length, 0);
        assert.equal(view.shown.text, own === before ? "general" : "welcome");
    }
});

test("questions that cannot be drawn let the member in", async () => {
    const view = await join(createHost());
    await view.run(() => view.ui.all(({ props }) => props.onError)[0].props.onError());
    assert.deepEqual([view.shown.text, view.listed()], ["welcome", ["welcome"]]);
});

test("a clicked alert opens its channel, and the questions wait", async () => {
    let wanted = "music";
    const view = await join(createHost(), { stubs: { takeChannel: () => { const now = wanted; wanted = undefined; return now; } } });
    assert.deepEqual([view.shown.text, view.shown.list.browse.waiting], ["music", true]);
    assert.deepEqual(view.listed(), ["welcome"]);
    let call;
    const asked = await join(createHost(), { stubs: { onReturnToCall: run => { call = run; return () => {}; }, takeReturn: () => undefined } });
    await asked.run(() => call({ address: `join-${next - 1}.test`, channelId: "lounge" }));
    assert.deepEqual([asked.shown.text, asked.shown.list.browse.waiting], ["lounge", true]);
});

test("Finish sends the answers once, however often it is pressed", async () => {
    const host = createHost(), view = await join(host);
    await view.choose("Arcade");
    await submit(view);
    await submit(view);
    let go;
    host.next = [() => new Promise(resolve => { go = resolve; })];
    await submit(view);
    await submit(view);
    // A second one would wait behind the first.
    await view.run(() => go({ state: "limited", seconds: 1 }));
    assert.equal(host.sent().length, 1);
});

test("whoever left the questions can open every channel, and change their list only after answering", async () => {
    const host = createHost(), view = await join(host);
    await view.press("Skip for now");
    await view.browse();
    assert.equal(view.shown.title, "Channels & Roles");
    assert.match(view.ui.text(), /You haven’t finished the questions for new members yet, so you can’t change your channel list/);
    const switches = view.ui.all(({ type }) => type === "switch");
    assert.deepEqual([switches.length, switches.every(({ props }) => props.disabled)], [9, true]);
    for (const { id } of channels) {
        await view.run(() => view.ui.find("View Channel: " + id).props.onClick());
        assert.equal(view.shown.text, id);
        await view.browse();
    }
    assert.equal(host.sent().length, 0);
    await view.press("Customize");
    assert.equal(view.ui.all(({ type }) => type === "input").length, 0, "the answers have only one place");
    await view.press("Continue");
    await view.choose("Arcade");
    for (let i = 0; i < 3; i++) await submit(view);
    await view.browse();
    await view.press("Browse Channels");
    await view.toggle("music");
    assert.deepEqual(view.listed(), ["welcome", "arcade", "music"]);
});

test("without a required question nothing is locked for ever: the switches wait for the first answer", async () => {
    const host = createHost(newcomer, { ...setup, questions: [sounds] }), view = await join(host);
    await view.press("Skip for now");
    await view.browse();
    assert.ok(view.ui.all(({ type }) => type === "switch").every(({ props }) => props.disabled));
    // They were answered in another window.
    host.own = { ...answered, answers: [] };
    await view.notice();
    assert.ok(view.ui.all(({ type }) => type === "switch").every(({ props }) => !props.disabled));
    assert.deepEqual([view.shown.title, view.shown.list.browse.waiting], ["Channels & Roles", false]);
});

test("a required question is asked again in each visit, and once in each", async () => {
    for (const [asked, again] of [[setup, true], [{ ...setup, questions: [sounds] }, false]]) {
        // The views share what the app remembers.
        let kept;
        const stubs = { startedAnswers: () => kept, keepStarted: (_place, now) => { kept = now; } };
        const host = createHost(newcomer, asked), first = await join(host, { stubs, visit: "first" });
        if (again) await first.choose("Arcade");
        await first.press("Skip for now");
        host.setup = { ...host.setup, revision: 5 };
        host.own = { ...newcomer, of: 5 };
        await first.notice();
        assert.equal(heading(first), "", "a notice does not ask again");
        assert.equal(heading(await join(host, { stubs, visit: "first" })), "", "nor does the same visit when it is drawn again");
        const second = await join(host, { stubs, visit: "second" });
        assert.equal(heading(second), again ? games.title : "");
        if (!again) continue;
        assert.deepEqual(second.chosen(), ["Arcade"], "what they chose is still there");
        await second.press("Skip for now");
        assert.equal(heading(await join(host, { stubs, visit: "second" })), "");
    }
});

test("late questions do not replace a channel that the member has opened", async () => {
    const late = async open => {
        const host = createHost();
        host.next = [{ state: "unclear" }];
        const view = await join(host);
        assert.deepEqual([heading(view), view.shown.text], ["", "general"], "a slow host does not keep the community closed");
        if (open) await view.open(open);
        await view.notice();
        return view;
    };
    for (const id of ["general", "music"]) {
        const view = await late(id);
        assert.deepEqual([heading(view), view.shown.text, view.shown.list.browse.waiting], ["", id, true]);
        await view.browse();
        await view.press("Continue");
        assert.equal(heading(view), games.title);
        await view.notice();
        assert.equal(heading(view), games.title);
    }
    assert.equal(heading(await late()), games.title, "without a choice they are asked");
});

test("late questions wait for whoever uses the open channel, whose threads keep their text only there", async () => {
    const page = view => view.ui.all(({ props }) => props.className === "ic-community")[0].props;
    const uses = {
        none: () => {}, click: view => page(view).onClickCapture({}), drop: view => page(view).onDropCapture?.({}), input: view => page(view).onInputCapture?.({}),
        dictation: view => page(view).onBeforeInputCapture({}), key: view => page(view).onKeyDownCapture({ key: "a", target: {}, currentTarget: {} })
    };
    for (const [name, use] of Object.entries(uses)) {
        const host = createHost();
        host.next = [{ state: "unclear" }];
        let write;
        // Its text goes with it, like that of a thread.
        const view = await join(host, { stubs: ui => ({ TextChannel: ui.drafted(({ draft, update }) => {
            write = text => update({ text });
            return ui.element("thread", {}, draft.text);
        }) }) });
        await view.run(() => { write("half a sentence"); use(view); });
        await view.notice();
        const text = view.ui.text(view.ui.all(({ type }) => type === "thread"));
        assert.deepEqual([heading(view), text], name === "none" ? [games.title, ""] : ["", "half a sentence"], name);
        if (name === "none") continue;
        assert.equal(view.shown.list.browse.waiting, true, name);
    }
});

test("using the questions themselves is no choice of a channel", async () => {
    const host = createHost(), view = await join(host), page = () => view.ui.all(({ props }) => props.className === "ic-community")[0].props;
    await view.run(() => page().onClickCapture({}));
    Object.assign(host, { setup: { ...setup, enabled: false, revision: 5, questions: [], defaults: [] }, own: { ...newcomer, enabled: false, channels: null, of: 5 } });
    await view.notice();
    Object.assign(host, { setup: { ...setup, revision: 6 }, own: { ...newcomer, of: 6 } });
    await view.notice();
    assert.equal(heading(view), games.title);
});

test("questions that are switched off and on again do not interrupt either", async () => {
    const host = createHost(), view = await join(host);
    const change = async (setup, own) => { Object.assign(host, { setup, own }); await view.notice(); };
    await change({ ...setup, enabled: false, revision: 5, questions: [], defaults: [] }, { ...newcomer, enabled: false, channels: null, of: 5 });
    await view.open("music");
    await change({ ...setup, revision: 6 }, { ...newcomer, of: 6 });
    assert.deepEqual([heading(view), view.shown.text], ["", "music"]);
    // Whoever went on with them by themselves is asked.
    await view.browse();
    await view.press("Continue");
    await change({ ...setup, enabled: false, revision: 7, questions: [], defaults: [] }, { ...newcomer, enabled: false, channels: null, of: 7 });
    await change({ ...setup, revision: 8 }, { ...newcomer, of: 8 });
    assert.equal(heading(view), games.title);
});

test("an alert that is clicked during the questions opens its channel", async () => {
    let wanted, click;
    const view = await join(createHost(), { stubs: { takeChannel: () => { const now = wanted; wanted = undefined; return now; }, subscribePlaces: run => { click = run; return () => {}; } } });
    assert.equal(heading(view), games.title);
    wanted = "music";
    await view.run(click);
    assert.deepEqual([heading(view), view.shown.text, view.shown.list.browse.waiting], ["", "music", true]);
});

test("each question takes the focus, and a screen reader hears whether it is required", async () => {
    let focused = 0;
    const view = await join(createHost(), { commit: (_tree, all) => { for (const { props } of all(({ type, props }) => type === "h2" && props.ref)) props.ref.current = { focus: () => focused++ }; } });
    const required = () => view.ui.all(({ props }) => props.role === "radiogroup" || props.role === "group").map(({ props }) => props["aria-required"]);
    assert.deepEqual([focused, required()], [1, [true]]);
    await view.choose("Arcade");
    assert.equal(focused, 1, "an answer leaves the focus where it is");
    await submit(view);
    assert.deepEqual([focused, required()], [2, [undefined]]);
    await submit(view);
    assert.equal(focused, 3);
});
