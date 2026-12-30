import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";
const hooks = registerHooks({ resolve(name, context, next) { return next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context); } });
const { createTyping } = await import("../plugin/typingMarks.ts");
const { liveBridge } = await import("../plugin/liveBridge.ts");
const { forumMemberName } = await import("../plugin/memberProfile.ts");
hooks.deregister();

const [alice, bob, carol, dave, erin] = Array.from("ABCDE", letter => "m_" + letter.repeat(43));
const mark = (members = [bob], channel = "general") => ({ op: "typing", channel, members });
const many = Array.from("ABCDEFGHIJK", letter => "m_" + letter.repeat(43));
const ready = { op: "ready", epoch: "first", seq: 0 };

test("marks ignore self, renew for ten seconds and clear on the author's first message", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0, changes = 0;
    t.mock.method(performance, "now", () => now);
    const typing = createTyping(alice, () => changes++);
    typing.arrived([]);
    typing.heard([alice, bob, carol]);
    assert.deepEqual(typing.members(), [bob, carol]);
    t.mock.timers.tick(5000);
    typing.heard([carol]);
    assert.equal(changes, 2);
    t.mock.timers.tick(5000);
    assert.deepEqual(typing.members(), [carol]);
    typing.arrived([{ id: "msg-1", authorId: carol }]);
    typing.heard([carol]);
    assert.deepEqual(typing.members(), [], "a batched mark after the message stays cleared");
    now = 2000;
    typing.heard([carol]);
    t.mock.timers.tick(9999);
    assert.deepEqual(typing.members(), [carol]);
    t.mock.timers.tick(1);
    assert.deepEqual(typing.members(), []);
});

function bridge(t, opted = true) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(Math, "random", () => 0);
    let now = 0, handlers;
    t.mock.method(performance, "now", () => now);
    const sent = [];
    const live = liveBridge((_query, callbacks) => {
        handlers = callbacks;
        return { close() {}, send: text => sent.push(JSON.parse(text)) };
    }, { typing: opted });
    t.after(live.stop);
    const say = frame => handlers.message(JSON.stringify(frame));
    say(ready);
    void live.watchMessages("general");
    return { live, sent, say, close: code => handlers.close(code), tick(ms) { now += ms; t.mock.timers.tick(ms); } };
}

test("only exact opt-in frames are sent and the five-second limit survives a switch and 4008", async t => {
    const { live, sent, say, close, tick } = bridge(t);
    live.sendTyping("general");
    void live.watchMessages("news");
    let reset;
    void live.nextTyping("news").then(notice => { reset = notice; });
    say(mark([carol]));
    close(4008);
    await Promise.resolve();
    assert.equal(reset, "reset");
    tick(1000);
    say(ready);
    tick(4499);
    live.sendTyping("news");
    assert.deepEqual(sent.filter(frame => frame.op === "typing"), [markFor("general")]);
    tick(1);
    live.sendTyping("news");
    assert.deepEqual(sent.filter(frame => frame.op === "typing"), [markFor("general"), markFor("news")]);
    assert.deepEqual(sent[0], { op: "watch", channel: "general", typing: true });
    // A late call from the channel before.
    tick(6000);
    live.sendTyping("general");
    assert.equal(sent.filter(frame => frame.op === "typing").length, 2);
    const refused = live.nextTyping("news");
    say({ op: "unwatched", channel: "news" });
    assert.equal(await refused, "reset");
    tick(5000);
    live.sendTyping("news");
    assert.equal(sent.filter(frame => frame.op === "typing").length, 2);
});

function markFor(channel) {
    return { op: "typing", channel };
}

test("an old host gets the plain watch and no typing request", async t => {
    const { live, sent } = bridge(t, false);
    live.sendTyping("general");
    assert.equal(await live.nextTyping("general"), "closed");
    assert.deepEqual(sent, [{ op: "watch", channel: "general" }]);
});

test("typing leaves the forum's quiet directory wait alone", async t => {
    const { live, say, tick } = bridge(t);
    assert.equal(await live.wait(), "refresh");
    const quiet = live.wait();
    for (let second = 0; second < 15; second++) {
        const waiting = live.nextTyping("general");
        say(mark());
        assert.deepEqual(await waiting, [bob]);
        tick(1000);
    }
    tick(1000);
    assert.equal(await quiet, "idle");
    const waiting = live.nextTyping("general");
    say(mark(many.slice(0, 10)));
    assert.equal((await waiting).length, 10);
});

for (const [what, bad] of [["another field", { ...mark(), text: "unexpected" }], ["eleven members", mark(many)], ["no member", mark([])],
    ["a name", mark(["Bob"])], ["a longer ID", mark([bob + "x"])], ["a number", mark([bob, 5])]]) {
    test("a typing frame with " + what + " ends the connection", async t => {
        const { live, say } = bridge(t);
        const waiting = live.nextTyping("general");
        say(bad);
        assert.equal(await waiting, "reset");
    });
}

test("the composer announces the shared names politely, follows one channel, and readers see marks without sending any", async () => {
    const timers = [];
    const ui = createRuntime({ globals: { setTimeout: (run, ms) => timers.push([run, ms]), clearTimeout: number => { timers[number - 1] = undefined; } } });
    const asks = [], sent = [], fails = [];
    const { Typing, useTyping } = ui.load("Typing.tsx", "Typing, useTyping", {
        forumMemberName, discordText: (_key, fallback) => fallback,
        messageLive: { nextTyping: () => new Promise((resolve, reject) => { asks.push(resolve); fails.push(reject); }), sendTyping: async (...args) => { sent.push(args); } }
    });
    const people = [{ id: bob, name: "Bob" }, { id: carol, name: "Carol" }, { id: dave, name: "Dave" }];
    const messages = [];
    const View = ({ allowed, id, memberTyping }) => {
        const { typists, typed } = useTyping({ session: { memberId: alice }, server: { memberTyping }, channel: { id }, liveKey: "key" }, allowed, messages);
        return [ui.element("button", { onClick: typed }), typists && ui.element(Typing, { people, members: typists })];
    };
    const show = (allowed, id = "general", memberTyping = true) => ui.render(View, { allowed, id, memberTyping });
    const status = () => ui.all(({ props }) => props.role === "status")[0];
    const edit = () => ui.all(({ type }) => type === "button")[0].props.onClick();
    show(true, "general", false);
    edit();
    assert.deepEqual([asks.length, sent.length, status()], [0, 0, undefined]);
    show(true);
    for (const [notice, expected] of [
        [[bob], "Bob is typing…"], [[carol], "Bob and Carol are typing…"], [[dave], "Bob, Carol, and Dave are typing…"],
        [[erin], "Several people are typing…"], ["reset", ""], [[bob], "Bob is typing…"]
    ]) {
        asks.shift()(notice);
        await ui.settle();
        assert.equal(ui.text(status()), expected);
    }
    edit();
    assert.equal(sent.length, 1);
    const old = asks.splice(0);
    show(true, "news");
    assert.equal(ui.text(status()), "");
    assert.equal(asks.length, 1);
    // The channel before asks no further.
    for (const answer of old) answer([carol]);
    await ui.settle();
    assert.deepEqual([asks.length, ui.text(status())], [1, ""]);

    // One failed request is repeated after a pause.
    asks.shift();
    fails.at(-1)(new Error("bridge"));
    await ui.settle();
    assert.equal(asks.length, 0);
    timers.findLast(timer => timer?.[1] === 5000)[0]();
    await ui.settle();
    asks.shift()([bob]);
    await ui.settle();
    assert.equal(ui.text(status()), "Bob is typing…");

    // Who may only read sees the marks too, but sends none.
    show(false, "news");
    edit();
    assert.deepEqual([sent.length, ui.text(status())], [1, "Bob is typing…"]);
});

test("the composer reports only nonblank user changes, and nothing when read-only, timed out or sending", () => {
    const ui = createRuntime(), told = [], rights = [];
    const { Composer } = ui.load("Composer.tsx", "Composer", {
        Tooltip: ({ children }) => children[0]({}), useTyping: (_room, allowed) => { rights.push(allowed); return { typed: () => told.push(true) }; }
    });
    const render = (server, more) => ui.render(Composer, {
        room: { channel: { id: "general", name: "general", type: "text" }, server },
        people: [], draft: { text: "Hello", plain: true, ...more }, update() {}, send() {}, sent() {}
    });
    render({ canSend: true });
    const box = ui.all(({ type }) => type === "textarea")[0].props;
    for (const value of ["Hello", " ", "Hello!"]) box.onChange({ target: { value } });
    assert.deepEqual(told, [true]);
    render({ canSend: false });
    render({ canSend: true, timedOutUntil: 1800000000000 });
    assert.deepEqual(rights, [true, false, false]);
    render({ canSend: true }, { sending: true });
    ui.all(({ type }) => type === "textarea")[0].props.onChange({ target: { value: "Hello again" } });
    assert.deepEqual(told, [true]);
});
