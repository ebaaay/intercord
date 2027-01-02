import assert from "node:assert/strict";
import test, { mock } from "node:test";

import { createVoiceLine } from "../plugin/voiceBridge.ts";
import { MAX_VOICE_SIGNAL_BYTES } from "../plugin/voiceSignal.ts";

const token = "r".repeat(42) + "A", other = "s".repeat(42) + "A";
const turn = { urls: ["turn:turn.example.org:3478?transport=udp"], username: "1798300000:label", credential: "c2FtcGxlLWNyZWRlbnRpYWw=", expires_in_ms: 1 };
const relay = "candidate:1 1 udp 41885439 198.51.100.1 50000 typ relay raddr 0.0.0.0 rport 0 generation 0";
const closed = { frames: [], closed: true };
const refused = { frames: [""], closed: true };

// The page's side has its own numbers, as the engine does.
function call(t, open, seat = "publish", version = 1, source) {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.after(() => mock.timers.reset());
    const sockets = [];
    const line = createVoiceLine("lounge", seat, open ?? (handlers => {
        const socket = {
            sent: [], closed: 0, seq: 0, end: handlers.close, raw: handlers.message,
            give(type, fields) {
                const text = JSON.stringify({ version, seq: socket.seq += 1, type, ...fields });
                handlers.message(text);
                return text;
            }
        };
        sockets.push(socket);
        return { send: text => socket.sent.push(JSON.parse(text)), close: () => { socket.closed += 1; } };
    }), async urls => urls, version, source);
    let seq = 0;
    return {
        line, sockets, socket: () => sockets.at(-1),
        connect() { seq = 0; line.connect(); },
        say: (type, fields) => line.send(JSON.stringify({ version, seq: seq += 1, type, ...fields })),
        join(fields) { this.say("join", { channel_id: "lounge", seat: "publish", muted: false, deafened: false, takeover: false, resume: false, ...fields }); },
        ready: fields => sockets.at(-1).give("ready", { expires_in_ms: 60_000, resumed: false, resume_token: token, turn, ...fields })
    };
}

test("the page gets every frame once and in order, and the reason with the last ones", async t => {
    const c = call(t);
    c.connect();
    const first = c.ready(), second = c.socket().give("speaking", { members: [] });
    assert.deepEqual(await c.line.next(), { frames: [first, second] });
    const pending = c.line.next();
    assert.throws(() => c.line.next(), /Already waiting/);
    const third = c.socket().give("speaking", { members: [] });
    assert.deepEqual(await pending, { frames: [third] });
    const quiet = c.line.next();
    mock.timers.tick(5000);
    assert.deepEqual(await quiet, { frames: [] });
    const last = c.socket().give("speaking", { members: [] });
    c.socket().end(401);
    c.socket().give("speaking", { members: [] });
    assert.deepEqual(await c.line.next(), { frames: [last], closed: true, status: 401 });
    assert.deepEqual(await c.line.next(), { ...closed, status: 401 });
    c.join();
    assert.deepEqual(c.socket().sent, []);
});

test("a page that stops asking loses its socket", async t => {
    const c = call(t);
    c.connect();
    const first = c.line.next();
    c.ready();
    await first;
    mock.timers.tick(14_999);
    assert.equal(c.socket().closed, 0);
    mock.timers.tick(1);
    assert.equal(c.socket().closed, 1);
    c.connect();
    mock.timers.tick(15_000);
    assert.equal(c.socket().closed, 1);
});

test("a flood ends the socket instead of filling memory", async t => {
    const c = call(t);
    c.connect();
    for (let i = 0; i < 256; i += 1) c.socket().give("speaking", { members: [] });
    assert.equal(c.socket().closed, 0);
    c.socket().give("speaking", { members: [] });
    assert.equal(c.socket().closed, 1);
    c.connect();
    const sdp = "a=x\r\n".repeat(5000);
    for (let i = 0; i < 29; i += 1) c.socket().give("answer", { sdp });
    assert.equal(c.socket().closed, 0);
    c.socket().give("answer", { sdp });
    assert.equal(c.socket().closed, 1);
});

test("a frame of the host that breaks the contract ends the call as protocol and is not passed on", async t => {
    const c = call(t);
    for (const text of ["", "{}", '{"version":1,"seq":2,"type":"speaking","members":[]}', '{"version":1,"seq":1,"type":"speaking","members":[],"grant":"x"}', "x".repeat(MAX_VOICE_SIGNAL_BYTES + 1)]) {
        c.connect();
        c.socket().raw(text);
        assert.deepEqual(await c.line.next(), refused, text.slice(0, 60));
        assert.equal(c.socket().closed, 1);
    }
});

test("the page can send only what belongs to the call that was started", async t => {
    const cases = {
        "another room": c => c.join({ channel_id: "other" }),
        "another kind of seat": c => c.join({ seat: "listen" }),
        "no join first": c => c.say("renew"),
        "a resume token it never got": c => c.join({ resume: other }),
        "an unknown field": c => c.join({ bearer: "x" }),
        "a second join": c => { c.join(); c.join(); },
        "a wrong number": c => { c.join(); c.line.send('{"version":1,"seq":7,"type":"renew"}'); },
        "a message of the gateway": c => { c.join(); c.say("speaking", { members: [] }); },
        "no text": c => c.line.send(7),
        "too much": c => c.line.send("x".repeat(MAX_VOICE_SIGNAL_BYTES + 1))
    };
    for (const [name, act] of Object.entries(cases)) {
        const c = call(t);
        c.connect();
        act(c);
        assert.deepEqual(await c.line.next(), refused, name);
        assert.equal(c.socket().closed, 1, name);
        assert.ok(c.socket().sent.length <= 1, name);
        mock.timers.reset();
    }
});

test("one click takes a seat over once, and only the last token resumes it", async t => {
    const c = call(t);
    c.connect();
    c.join({ takeover: true });
    c.ready();
    c.ready({ resumed: true, resume_token: other });
    await c.line.next();
    c.connect();
    c.join({ resume: other });
    assert.equal(c.socket().sent[0].resume, other);
    c.connect();
    c.join({ resume: token });
    assert.deepEqual(await c.line.next(), refused);
    c.connect();
    c.join({ takeover: true });
    assert.deepEqual(await c.line.next(), refused);
    assert.deepEqual(c.socket().sent, []);
});

test("no address but the relay's leaves the page, in an offer or after it", async t => {
    const good = `v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\na=${relay}\r\n`;
    const bad = {
        host: "candidate:1 1 udp 2113937151 192.168.1.2 53 typ host generation 0",
        mdns: "candidate:1 1 udp 2113937151 2f1c.local 53 typ host generation 0",
        srflx: "candidate:1 1 udp 1686052607 203.0.113.9 53 typ srflx raddr 0.0.0.0 rport 0",
        prflx: "candidate:1 1 udp 1686052607 203.0.113.9 53 typ prflx raddr 0.0.0.0 rport 0",
        "a relay with the own address": relay.replace("0.0.0.0", "203.0.113.9"),
        "a host that calls itself a relay later": "candidate:1 1 udp 2113937151 192.168.1.2 53 typ host x typ relay",
        "a relay with a second own address": relay + " raddr 203.0.113.9 rport 1",
        "a relay with the own address in capitals": relay.replace("raddr 0.0.0.0", "RADDR 203.0.113.9")
    };
    const ok = call(t);
    ok.connect();
    ok.join();
    ok.say("offer", { sdp: good });
    for (const candidate of [relay, relay.replace("0.0.0.0", "::"), relay.replace(" raddr 0.0.0.0 rport 0", "")]) ok.say("candidate", { candidate, sdp_mid: "0" });
    assert.equal(ok.socket().sent.length, 5);
    mock.timers.reset();
    const hidden = `${relay}\r\na=${bad.host}`;
    const two = call(t);
    two.connect();
    two.join();
    two.say("candidate", { candidate: hidden, sdp_mid: "0" });
    assert.equal(two.socket().sent.length, 1, "a second line in one candidate");
    assert.deepEqual(await two.line.next(), refused, "a second line in one candidate");
    mock.timers.reset();
    for (const [name, candidate] of Object.entries(bad)) {
        for (const send of [c => c.say("candidate", { candidate, sdp_mid: "0" }), c => c.say("offer", { sdp: good + `a=${candidate}\r\n` }), c => c.say("offer", { sdp: `v=0\na=${candidate}\n` })]) {
            const c = call(t);
            c.connect();
            c.join();
            send(c);
            assert.equal(c.socket().sent.length, 1, name);
            assert.deepEqual(await c.line.next(), refused, name);
            mock.timers.reset();
        }
    }
});

// What is there now, without a wait for what never comes.
function soon(c) {
    const news = c.line.next();
    mock.timers.tick(5000);
    return news;
}

test("the line of a picture carries that picture and nothing of the call", async t => {
    const fields = { channel_id: "lounge", source: "screen", seat: "watch", takeover: true, resume: false };
    const open = () => {
        const c = call(t, undefined, "watch", 2, "screen");
        c.connect();
        return c;
    };
    const good = open();
    good.say("join", fields);
    const ready = good.ready(), answer = good.socket().give("answer", { sdp: "v=0" });
    good.say("renew");
    assert.deepEqual(await good.line.next(), { frames: [ready, answer] });
    good.line.stop();
    assert.deepEqual(good.socket().sent.map(({ type, version }) => [type, version]), [["join", 2], ["renew", 2], ["leave", 2]]);
    mock.timers.reset();

    const wrong = {
        "the other picture": c => c.say("join", { ...fields, source: "camera" }),
        "sending instead of watching": c => c.say("join", { ...fields, seat: "send" }),
        "the call itself": c => c.join(),
        "another room": c => c.say("join", { ...fields, channel_id: "other" }),
        "a mute": c => { c.say("join", fields); c.say("mute", { muted: true }); },
        "version 1": c => c.line.send(JSON.stringify({ version: 1, seq: 1, type: "renew" })),
        "the room from the host": c => c.socket().give("participants", { set: [], left: ["m_" + "a".repeat(42) + "A"] }),
        "the speakers from the host": c => c.socket().give("speaking", { members: [] })
    };
    for (const [name, act] of Object.entries(wrong)) {
        const c = open();
        act(c);
        assert.deepEqual(await soon(c), refused, name);
        assert.ok(c.socket().sent.every(({ type }) => type === "join"), name);
        mock.timers.reset();
    }

    // And a call opens no picture.
    const talk = call(t, undefined, "publish", 2);
    talk.connect();
    talk.say("join", fields);
    assert.deepEqual(await soon(talk), refused);
});

test("the end of the call says leave once, and nothing opens again", async t => {
    const c = call(t);
    c.connect();
    c.join();
    const waiting = c.line.next();
    c.ready();
    await waiting;
    const pending = c.line.next();
    c.line.stop();
    c.line.stop();
    assert.deepEqual(await pending, { ...closed, over: true });
    assert.deepEqual(c.socket().sent.map(({ type, seq }) => [type, seq]), [["join", 1], ["leave", 2]]);
    assert.equal(c.socket().closed, 1);
    c.connect();
    assert.equal(c.sockets.length, 1);
    assert.deepEqual(await c.line.next(), { ...closed, over: true });

    // Without a seat, or after the page's own leave, there is nothing to say.
    for (const before of [() => {}, d => { d.ready(); d.say("leave"); }, d => { d.ready(); d.socket().give("closed", { reason: "authority" }); }]) {
        mock.timers.reset();
        const d = call(t);
        d.connect();
        d.join();
        before(d);
        const { length } = d.socket().sent;
        d.line.stop();
        assert.equal(d.socket().sent.length, length);
    }
});

test("a socket that cannot be opened, or closes while it opens, counts as lost", async t => {
    let late = 0;
    for (const open of [() => { throw new Error("no"); }, handlers => { handlers.close(); return { send() {}, close: () => { late += 1; } }; }]) {
        const c = call(t, open);
        assert.deepEqual(await c.line.next(), closed);
        c.connect();
        assert.deepEqual(await c.line.next(), closed);
        mock.timers.reset();
    }
    assert.equal(late, 1);
});
