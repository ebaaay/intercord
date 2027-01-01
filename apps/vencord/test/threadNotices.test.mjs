import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({ resolve(name, context, next) { return next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context); } });
const { liveBridge } = await import("../plugin/liveBridge.ts");
const { threadTarget } = await import("../plugin/live.ts");
hooks.deregister();

const ready = '{"op":"ready","epoch":"boot-1","seq":0}', target = threadTarget("thread-1");
const news = (thread, message, channel = "general") => JSON.stringify({ op: "thread", thread, channel, message });
const about = (op, more) => JSON.stringify({ op, thread: "thread-1", ...more });

function open(t, follow) {
    const sockets = [];
    const bridge = liveBridge((_query, handlers) => {
        const socket = { ...handlers, sent: [], closed: false, send(text) { this.sent.push(JSON.parse(text)); }, close() { this.closed = true; } };
        sockets.push(socket);
        return socket;
    }, follow);
    t.after(bridge.stop);
    sockets[0].message(ready);
    return { bridge, sockets, socket: sockets[0] };
}

test("news about private threads are asked for on every connection, and a burst is one notice for each thread", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { bridge, sockets, socket } = open(t, { threads: true });
    assert.deepEqual(socket.sent, [{ op: "threads" }]);
    assert.equal(await bridge.wait(), "refresh");
    for (const frame of [news("thread-1", "fmsg-5"), news("thread-1", "fmsg-6"), news("thread-2"), news("thread-1")]) socket.message(frame);
    assert.deepEqual(await bridge.wait(), { threads: [["thread-1", "general", "fmsg-6"], ["thread-2", "general"]] });
    const next = bridge.wait();
    socket.message(news("thread-3", "fmsg-7", "crew"));
    assert.deepEqual(await next, { threads: [["thread-3", "crew", "fmsg-7"]] });
    socket.close();
    socket.message("not a frame");
    t.mock.timers.tick(1000);
    sockets[1].message(ready);
    assert.deepEqual(sockets[1].sent, [{ op: "threads" }]);
});

test("a thread notice that is odd or was not asked for ends the connection and tells nothing", async t => {
    for (const wrong of [{ op: "thread", thread: "thread-0", channel: "general" }, { op: "thread", thread: "thread-1" }, { op: "thread", thread: "thread-1", channel: "a/b" },
        { op: "thread", thread: "thread-1", channel: "general", message: "msg-1" }, { op: "thread", thread: "thread-1", channel: "general", title: "Repairs" }]) {
        const { bridge, socket } = open(t, { threads: true });
        assert.equal(await bridge.wait(), "refresh");
        socket.message(JSON.stringify(wrong));
        assert.equal(socket.closed, true, JSON.stringify(wrong));
        assert.equal(await bridge.wait(), "offline");
    }
    const { socket } = open(t, { reads: true });
    assert.deepEqual(socket.sent, [{ op: "reads" }]);
    socket.message(news("thread-1", "fmsg-5"));
    assert.equal(socket.closed, true);
});

test("an open thread is watched in place of its channel, again after a reconnect, and its loss is told once", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { bridge, sockets, socket } = open(t, { typing: true });
    let notice = bridge.watchMessages("general");
    assert.deepEqual(socket.sent.pop(), { op: "watch", channel: "general", typing: true });
    const thread = bridge.watchMessages(target);
    assert.equal(await notice, "closed", "Leaving the channel must end its wait");
    assert.deepEqual(socket.sent.pop(), { op: "watch", thread: "thread-1" });
    bridge.sendTyping("general");
    bridge.sendTyping(target);
    assert.ok(!socket.sent.some(({ op }) => op === "typing"), "Nobody may hear of typing in a thread");
    socket.message('{"op":"message","channel":"general","kind":"create"}');
    socket.message('{"op":"message","channel":"thread-1","kind":"create"}');
    socket.message('{"op":"message","thread":"thread-2","kind":"create"}');
    socket.message(about("watching"));
    assert.equal(await thread, "refresh");
    for (const kind of ["create", "update"]) {
        notice = bridge.nextMessages(target);
        socket.message(about("message", { kind }));
        assert.equal(await notice, "refresh");
    }
    notice = bridge.nextMessages(target);
    socket.message("not a frame");
    assert.equal(await notice, "offline");
    t.mock.timers.tick(1000);
    sockets[1].message(ready);
    assert.deepEqual(sockets[1].sent, [{ op: "watch", thread: "thread-1" }]);
    notice = bridge.nextMessages(target);
    sockets[1].message(about("unwatched"));
    assert.equal(await notice, "gone");
    notice = bridge.nextMessages(target);
    sockets[1].message(about("unwatched"));
    t.mock.timers.tick(20_000);
    assert.equal(await notice, "idle");
    bridge.unwatchMessages(target);
    assert.deepEqual(sockets[1].sent.pop(), { op: "watch", channel: null });
});

test("a lost channel is still no lost thread", async t => {
    const { bridge, socket } = open(t);
    assert.equal(await bridge.wait(), "refresh");
    const notice = bridge.watchMessages("general"), catalog = bridge.wait();
    socket.message('{"op":"unwatched","channel":"general"}');
    assert.deepEqual([await notice, await catalog], ["offline", "refresh"]);
});
