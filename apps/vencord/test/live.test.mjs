import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { createLive } from "../plugin/live.ts";

const hooks = registerHooks({ resolve(name, context, next) { return next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context); } });
const { liveBridge } = await import("../plugin/liveBridge.ts");
hooks.deregister();

function fixture(t, reads) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const connections = [];
    const notifications = [];
    const session = createLive((query, handlers) => {
        const socket = {
            query, closed: false, sent: [],
            send(text) { this.sent.push(JSON.parse(text)); },
            close() { this.closed = true; handlers.close(); },
            disconnect: handlers.close,
            raw: handlers.message,
            frame(op, seq, kind, epoch = "boot-1") {
                handlers.message(JSON.stringify({ op, epoch, seq, kind }));
            }
        };
        connections.push(socket);
        return socket;
    }, {
        invalidate: () => notifications.push("refresh"), status: ready => notifications.push(ready), revoked: () => notifications.push("revoked"),
        reads: reads && (() => notifications.push("reads"))
    });
    t.after(session.stop);
    return { connections, notifications, tick: ms => t.mock.timers.tick(ms), stop: session.stop };
}

test("invalidates on ready and ordered events, ignoring duplicates and late frames after stop", t => {
    const { connections, notifications, stop, tick } = fixture(t);
    const [socket] = connections;
    assert.equal(socket.query, "");
    socket.frame("ready", 0);
    socket.frame("event", 1, "create");
    socket.frame("event", 2, "update");
    socket.frame("event", 1, "update");
    socket.frame("event", 3, "delete");
    stop();
    stop();
    socket.frame("event", 4, "create");
    socket.disconnect();
    tick(60_000);
    assert.deepEqual(notifications, [true, "refresh", "refresh", "refresh", "refresh"]);
    assert.equal(connections.length, 1);
    assert.equal(socket.closed, true);
    assert.deepEqual(socket.sent, []);
});

test("resumes interrupted replay from the last committed sequence and refreshes once at ready", t => {
    const { connections, notifications, tick } = fixture(t);
    const [first] = connections;
    first.frame("ready", 3);
    first.frame("event", 4, "create");
    first.disconnect();
    tick(1000);
    const second = connections[1];
    assert.equal(second.query, "?epoch=boot-1&seq=4");
    second.frame("event", 5, "update");
    second.disconnect();
    tick(2000);
    const third = connections[2];
    assert.equal(third.query, second.query);
    first.frame("event", 5, "update");
    second.disconnect(1008);
    third.frame("event", 5, "update");
    third.frame("event", 6, "delete");
    third.frame("ready", 6);
    assert.deepEqual(notifications, [true, "refresh", "refresh", false, false, true, "refresh"]);
    third.disconnect();
    tick(4000);
    assert.equal(connections[3].query, "?epoch=boot-1&seq=6");
});

test("reset replaces an expired resume cursor and supports a restarted gateway", t => {
    const { connections, notifications, tick } = fixture(t);
    connections[0].frame("ready", 7);
    connections[0].disconnect();
    tick(1000);
    connections[1].frame("reset", 0, undefined, "boot-2");
    connections[1].frame("ready", 0, undefined, "boot-2");
    connections[1].disconnect();
    tick(2000);
    assert.equal(connections[2].query, "?epoch=boot-2&seq=0");
    assert.deepEqual(notifications, [true, "refresh", false, true, "refresh", false]);
});

test("gaps, inconsistent pongs, epoch changes and incomplete replays force a full resync", t => {
    const { connections, notifications, tick } = fixture(t);
    connections[0].frame("ready", 4);
    connections[0].frame("event", 6, "create");
    tick(1000);
    assert.equal(connections[1].query, "");
    connections[1].frame("ready", 6);
    tick(15_000);
    connections[1].frame("pong", 7);
    tick(2000);
    assert.equal(connections[2].query, "");
    connections[2].frame("ready", 7);
    connections[2].frame("event", 8, "delete", "boot-2");
    tick(4000);
    assert.equal(connections[3].query, "");
    connections[3].frame("ready", 8);
    connections[3].disconnect();
    tick(8000);
    connections[4].frame("ready", 10);
    tick(16_000);
    assert.equal(connections[5].query, "");
    assert.equal(notifications.filter(n => n === true).length, 4);
});

test("heartbeats govern connection health even when events continue to arrive", t => {
    const { connections, tick, notifications } = fixture(t);
    tick(10_000);
    assert.equal(connections[0].closed, true);
    tick(1000);
    const socket = connections[1];
    socket.frame("ready", 9);
    tick(15_000);
    assert.deepEqual(socket.sent, [{ op: "ping" }]);
    socket.frame("pong", 9);
    tick(15_000);
    assert.equal(socket.sent.length, 2);
    socket.frame("event", 10, "update");
    tick(10_000);
    assert.equal(socket.closed, true);
    tick(1000);
    assert.equal(connections[2].query, "?epoch=boot-1&seq=10");
    assert.deepEqual(notifications, [false, true, "refresh", "refresh", false]);
});

test("malformed frames close the socket without trusting their cursors, retry delay is bounded", t => {
    const { connections, notifications, tick, stop } = fixture(t);
    const frames = [
        "{", "null", " ".repeat(1025),
        ...["", "bad&seq=10", "x".repeat(129)].map(epoch => JSON.stringify({ op: "ready", epoch, seq: 0 })),
        ...[-1, 1.5, "3", 2 ** 53].map(seq => JSON.stringify({ op: "ready", epoch: "valid", seq })),
        JSON.stringify({ op: "event", epoch: "valid", seq: 0, kind: "unknown" }),
        JSON.stringify({ op: "unknown", epoch: "valid", seq: 0 })
    ];
    for (const [i, frame] of frames.entries()) {
        const socket = connections[i];
        assert.equal(socket.query, "");
        socket.raw(frame);
        assert.equal(socket.closed, true);
        tick(Math.min(1000 * 2 ** i, 30_000) - 1);
        assert.equal(connections.length, i + 1);
        tick(1);
    }
    connections.at(-1).disconnect();
    stop();
    tick(60_000);
    assert.equal(connections.length, frames.length + 1);
    assert.ok(notifications.every(n => n === false));
});

test("permission revocation stops reconnecting and reports loss of access", t => {
    const { connections, notifications, tick } = fixture(t);
    connections[0].frame("ready", 12);
    connections[0].disconnect(1008);
    tick(90_000);
    assert.deepEqual(notifications, [true, "refresh", false, "revoked"]);
    assert.equal(connections.length, 1);
});

test("a host that has no room for another socket is asked again, each time later, without a sign-out", t => {
    const { connections, notifications, tick } = fixture(t);
    for (let i = 0; i < 7; i++) {
        connections[i].disconnect(1013);
        tick(Math.min(1000 * 2 ** i, 30_000) - 1);
        assert.equal(connections.length, i + 1);
        tick(1);
        assert.equal(connections.length, i + 2);
    }
    assert.ok(notifications.every(notice => notice === false));
    // Once there is room, the socket works as usual.
    connections[7].frame("ready", 1);
    assert.deepEqual(notifications.slice(-2), [true, "refresh"]);
});

test("connection and ping failures enter the same retry loop", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let attempts = 0;
    const subscription = createLive((query, handlers) => {
        if (++attempts === 1) throw new Error("offline");
        handlers.message('{"op":"ready","epoch":"boot-1","seq":1}');
        return { send() { throw new Error("closed"); }, close() {} };
    }, { invalidate() {} });
    t.mock.timers.tick(1000);
    t.mock.timers.tick(15_000);
    t.mock.timers.tick(2000);
    assert.equal(attempts, 3);
    subscription.stop();
});

test("read notices are asked for on every connection and leave the resume cursor alone", t => {
    const { connections, notifications, tick } = fixture(t, true);
    const [first] = connections;
    first.frame("ready", 3);
    assert.deepEqual(first.sent, [{ op: "reads" }]);
    first.raw('{"op":"reads"}');
    first.frame("event", 4, "update");
    first.raw('{"op":"reads"}');
    first.disconnect();
    tick(1000);
    assert.equal(connections[1].query, "?epoch=boot-1&seq=4");
    connections[1].frame("ready", 4);
    assert.deepEqual(connections[1].sent, [{ op: "reads" }]);
    assert.deepEqual(notifications, [true, "refresh", "reads", "refresh", "reads", false, true, "refresh"]);
    connections[1].raw('{"op":"reads","channel":"general"}');
    assert.equal(connections[1].closed, true, "a notice says nothing else");
});

test("a host that was not asked for read notices may not send one", t => {
    const { connections, notifications } = fixture(t);
    connections[0].frame("ready", 0);
    connections[0].raw('{"op":"reads"}');
    assert.equal(connections[0].closed, true);
    assert.ok(!notifications.includes("reads"));
});

test("unread notices are asked for on every connection, and only exact ones count", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const news = [], sockets = [];
    const live = createLive((_query, handlers) => {
        const socket = { ...handlers, sent: [], closed: false, send(text) { this.sent.push(text); }, close() { this.closed = true; } };
        sockets.push(socket);
        return socket;
    }, { invalidate() {}, unread: (...args) => news.push(args) });
    t.after(live.stop);
    const ready = '{"op":"ready","epoch":"boot-1","seq":0}', notice = '{"op":"unread","channel":"news","message":"msg-9"}';
    sockets[0].message(ready);
    assert.deepEqual(sockets[0].sent, ['{"op":"unread"}']);
    sockets[0].message(notice);
    assert.deepEqual(news, [["news", "msg-9"]]);
    for (const wrong of [
        { op: "unread", channel: "news" }, { op: "unread", channel: "a/b", message: "msg-9" }, { op: "unread", channel: "news", message: "msg-0" },
        { op: "unread", channel: "news", message: 9 }, { op: "unread", channel: "news", message: "msg-9", content: "text" }
    ]) {
        sockets.at(-1).message(JSON.stringify(wrong));
        assert.ok(sockets.at(-1).closed, JSON.stringify(wrong));
        t.mock.timers.tick(30_000);
        sockets.at(-1).message(ready);
        assert.deepEqual(sockets.at(-1).sent, ['{"op":"unread"}']);
    }
    assert.equal(news.length, 1);
});

test("numbers of mentions come only when asked for, and a burst adds them up once", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ready = '{"op":"ready","epoch":"boot-1","seq":0}';
    const news = (message, mentions, channel = "news") => JSON.stringify({ op: "unread", channel, message: "msg-" + message, mentions });
    function open(follow) {
        const sockets = [];
        const bridge = liveBridge((_query, handlers) => {
            const socket = { ...handlers, sent: [], closed: false, send(text) { this.sent.push(text); }, close() { this.closed = true; } };
            sockets.push(socket);
            return socket;
        }, follow);
        t.after(bridge.stop);
        sockets[0].message(ready);
        return { bridge, socket: sockets[0] };
    }
    const { bridge, socket } = open({ unread: true, mentions: true });
    assert.deepEqual(socket.sent, ['{"op":"unread","mentions":true}']);
    assert.equal(await bridge.wait(), "refresh");
    for (const frame of [news(5, 1), news(6, 2), news(6, 2), news(7), news(3, undefined, "other")]) socket.message(frame);
    assert.deepEqual(await bridge.wait(), { unread: [["news", "msg-7", 3], ["other", "msg-3"]] });
    const next = bridge.wait();
    socket.message(news(8, 100));
    assert.deepEqual(await next, { unread: [["news", "msg-8", 100]] });
    for (const wrong of [0, 101, 1.5, "1", null, true]) {
        const { socket } = open({ unread: true, mentions: true });
        socket.message(news(9, wrong));
        assert.equal(socket.closed, true, String(wrong));
    }
    const older = open({ unread: true }).socket;
    assert.deepEqual(older.sent, ['{"op":"unread"}']);
    older.message(news(9, 1));
    assert.equal(older.closed, true, "a host may not send what was not asked for");
});
