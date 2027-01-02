// Who may have a voice call, with which bearer, and everything in the main process that ends it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test, { after } from "node:test";
import { setImmediate } from "node:timers/promises";

import "./desktopFixture.mjs";
const { createDesktopMembership } = await import("../plugin/desktopMembership.ts");
const { createChat, UnauthorizedResponse, UnavailableResponse } = await import("../plugin/chat.ts");

const member = "m_" + "a".repeat(42) + "A", token = "r".repeat(42) + "A";
const voiceChat = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
const voiceChatV2 = { version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true };
const turn = { urls: ["turn:turn.example.org:3478?transport=udp"], username: "1798300000:label", credential: "c2FtcGxlLWNyZWRlbnRpYWw=", expires_in_ms: 1 };

// A call waits for its page for 15 seconds, and so would this file.
const senders = [];
after(() => { for (const sender of senders) sender.emit("destroyed"); });

async function signedIn({ voice = voiceChat, pictures } = {}) {
    const sockets = [], state = { pictures };
    let serial = 0;
    const connect = address => ({
        canSend: false,
        async request(_host, path) {
            const host = address.split("/")[0];
            if (path === "/.well-known/communities") return { version: 1, origin: "https://" + host, default: "retro", communities: { retro: "retro" } };
            return { id: "retro", name: "Retro", membership: { version: 1, direct: true }, signIn: { version: 1, issuer: "https://signin.example" }, ...(state.voice ?? voice) && { voiceChat: state.voice ?? voice }, ...state.pictures && { voiceChatV2: state.pictures } };
        }
    });
    const membership = createDesktopMembership({
        anonymous: createChat(connect), connect, issuer: "https://signin.example", configured: () => true, trusts: () => true,
        identify: async () => ({ memberId: member, proof: "p", format: "icp2", discordId: "101" }),
        async request(origin, { method, path }) {
            if (path.endsWith("/renew")) return state.renewal();
            if (path.endsWith("/ownership")) throw new UnauthorizedResponse("no", state.refusal);
            if (method === "DELETE") return undefined;
            return { metadata: { origin, community_id: "retro", member_id: member, remaining_ms: 900_000 }, credential: String(++serial).padStart(43, "A") };
        },
        watch() {},
        turnLookup: (_host, _options, done) => done(null, [{ address: "1.1.1.1", family: 4 }]),
        voice(origin, path, credential, signal, handlers) {
            const socket = { origin, path, credential, signal, sent: [], open: true, ...handlers };
            sockets.push(socket);
            return { send: text => socket.sent.push(JSON.parse(text).type), close() { if (socket.open) { socket.open = false; handlers.close(); } } };
        }
    });
    const sender = new EventEmitter();
    senders.push(sender);
    async function open(host = "good.example", account = "101") {
        const visit = randomUUID();
        const seen = await membership.observe({ sender }, visit, account, host);
        if (seen.state === "ready") {
            membership.action(sender, visit, "resume", seen.origin, seen.id);
            while (membership.status(sender, visit).state === "pending") await setImmediate();
        }
        assert.equal(membership.status(sender, visit).state, "active");
        return visit;
    }
    const visit = await open(), key = randomUUID();
    const start = (...changes) => membership.startCall(sender, ...changes.length ? changes : [visit, key, "lounge", "publish"]);
    return { membership, sender, sockets, state, open, visit, key, start, line: () => membership.call(sender, key) };
}

async function inCall() {
    const s = await signedIn();
    s.start();
    const line = s.line();
    line.connect();
    line.send(JSON.stringify({ version: 1, seq: 1, type: "join", channel_id: "lounge", seat: "publish", muted: false, deafened: false, takeover: true, resume: false }));
    s.sockets[0].message(JSON.stringify({ version: 1, seq: 1, type: "ready", expires_in_ms: 60_000, resumed: false, resume_token: token, turn }));
    const { frames } = await line.next();
    // The address that the route's own lookup gave, not the host's name.
    assert.deepEqual(frames.map(text => JSON.parse(text).turn.urls), [["turn:1.1.1.1:3478?transport=udp"]]);
    return { ...s, line, news: line.next() };
}

test("a call opens only the voice path of the community on screen, with the bearer of the sign-in", async () => {
    const { sockets, line, visit } = await inCall();
    const [{ origin, path, credential, sent }] = sockets;
    assert.deepEqual([origin, path, credential, sent], ["https://good.example", "/v1/communities/retro/voice/live", "1".padStart(43, "A"), ["join"]]);
    assert.ok(!JSON.stringify([line, visit]).includes(credential));
});

test("no call without a host that offers voice, a sign-in, the open view and the right key", async () => {
    for (const voice of [undefined, null, { ...voiceChat, version: 2 }, { ...voiceChat, audioOnly: false }, { ...voiceChat, more: 1 }]) {
        const s = await signedIn({ voice: voice ?? false });
        assert.throws(() => s.start(), /No voice here/);
        assert.equal(s.line(), undefined);
    }
    const s = await signedIn();
    assert.throws(() => s.start(randomUUID(), s.key, "lounge", "publish"), /No voice here/);
    s.start();
    assert.equal(s.membership.call(s.sender, randomUUID()), undefined);
    assert.equal(s.membership.call(new EventEmitter(), s.key), undefined);
    await s.membership.signOut(s.sender, s.visit);
    assert.throws(() => s.start(), /No voice here/);
    assert.deepEqual(s.sockets, []);
});

const ends = {
    "closing": s => s.membership.close(s.sender, s.visit),
    "signing out": s => s.membership.signOut(s.sender, s.visit),
    "leaving the community": s => s.membership.leave(s.sender, s.visit),
    "another Discord account": s => s.membership.account(s.sender, "102"),
    "logging out of Discord": s => s.membership.account(s.sender),
    "removing the community": s => s.membership.forget(s.sender, "good.example"),
    "a closed window": s => s.sender.emit("destroyed"),
    "a reload": s => s.sender.emit("did-navigate"),
    "a crashed page": s => s.sender.emit("render-process-gone"),
    "a second call": s => s.start(s.visit, randomUUID(), "other", "listen")
};
for (const [name, end] of Object.entries(ends)) {
    test(name + " ends the call at once, and the host hears it", async () => {
        const s = await inCall();
        const done = end(s);
        assert.deepEqual(s.sockets[0].sent, ["join", "leave"]);
        assert.equal(s.sockets[0].open, false);
        assert.deepEqual(await s.news, { frames: [], closed: true, over: true });
        assert.equal(s.membership.call(s.sender, s.key), undefined);
        await done;
        // Nothing that is left of it can open it again.
        s.line.connect();
        assert.equal(s.sockets.length, 1);
    });
}

// A camera that is sent and a screen that is watched, beside the call.
async function showing() {
    const s = await signedIn({ pictures: voiceChatV2 });
    assert.equal(s.start(), 2);
    const ready = JSON.stringify({ version: 2, seq: 1, type: "ready", expires_in_ms: 60_000, resumed: false, resume_token: token, turn });
    s.line().connect();
    s.line().send(JSON.stringify({ version: 2, seq: 1, type: "join", channel_id: "lounge", seat: "publish", muted: false, deafened: false, takeover: true, resume: false }));
    s.sockets[0].message(ready);
    const show = (source, seat, call = s.key) => {
        const key = randomUUID();
        s.membership.startPicture(s.sender, call, key, source, seat);
        const line = s.membership.call(s.sender, key), index = s.sockets.length;
        line.connect();
        line.send(JSON.stringify({ version: 2, seq: 1, type: "join", channel_id: "lounge", source, seat, takeover: true, resume: false }));
        s.sockets[index].message(ready);
        return { key, line, socket: s.sockets[index] };
    };
    return { ...s, show, camera: show("camera", "send"), screen: show("screen", "watch") };
}

for (const [name, end] of Object.entries(ends)) {
    test(name + " ends the pictures too, before the call", async () => {
        const s = await showing(), left = [];
        for (const [index, { sent }] of s.sockets.entries()) sent.push = type => { left.push(index); return [].push.call(sent, type); };
        const done = end(s);
        assert.deepEqual([s.camera, s.screen].map(({ socket }) => [[...socket.sent], socket.open]), [[["join", "leave"], false], [["join", "leave"], false]]);
        assert.deepEqual(left, [1, 2, 0]);
        for (const { key, line } of [s.camera, s.screen]) {
            assert.equal(s.membership.call(s.sender, key), undefined);
            line.connect();
        }
        await done;
        assert.equal(s.sockets.length, 3);
    });
}

test("a picture belongs to the call that runs, and there is one of each kind", async () => {
    const s = await showing(), refused = { message: "No call here" };
    assert.deepEqual(s.sockets.map(({ path }) => path), Array(3).fill("/v1/communities/retro/voice/live"));
    const again = s.show("camera", "send");
    assert.deepEqual([s.camera.socket.open, s.screen.socket.open, s.sockets[0].open], [false, true, true]);
    s.membership.stopCall(s.sender, again.key);
    assert.deepEqual([again.socket.sent, s.screen.socket.open, s.sockets[0].open], [["join", "leave"], true, true]);
    assert.throws(() => s.show("camera", "send", randomUUID()), refused);
    assert.throws(() => s.membership.startPicture(s.sender, s.key, s.key, "camera", "send"), refused);
    s.membership.stopCall(s.sender, s.key);
    assert.equal(s.screen.socket.open, false);
    assert.throws(() => s.show("camera", "send"), refused);

    const older = await signedIn();
    assert.equal(older.start(), 1);
    assert.throws(() => older.membership.startPicture(older.sender, older.key, randomUUID(), "camera", "send"), refused);
});

test("a host that no longer has pictures keeps the call", async () => {
    const s = await showing();
    s.state.pictures = { ...voiceChatV2, version: 3 };
    await s.open("second.example");
    await s.open();
    assert.deepEqual(s.sockets.map(({ open }) => open), [true, false, false]);
});

test("a call goes on while other views are open, and ends with the sign-in that is left behind", async () => {
    const s = await inCall();
    s.membership.hide(s.sender, s.visit);
    await s.open("second.example");
    assert.deepEqual([s.sockets[0].sent, s.sockets[0].open], [["join"], true]);
    s.sockets[0].message(JSON.stringify({ version: 1, seq: 2, type: "speaking", members: [] }));
    assert.equal((await s.news).frames.length, 1);
    // A lost socket opens again with the kept sign-in.
    s.line.connect();
    assert.equal(s.sockets[1].origin, "https://good.example");
    // Coming back takes over the same call, and signing out there ends it.
    const back = await s.open();
    assert.ok(s.line === s.membership.call(s.sender, s.key) && s.sockets[1].open);
    await s.membership.signOut(s.sender, back);
    assert.equal(s.sockets[1].open, false);
    assert.equal(s.membership.call(s.sender, s.key), undefined);
});

const endsBehind = {
    "another Discord account": s => s.membership.account(s.sender, "102"),
    "logging out of Discord": s => s.membership.account(s.sender),
    "removing the community": s => s.membership.forget(s.sender, "good.example"),
    "a reload": s => s.sender.emit("did-navigate"),
    "a second call": (s, visit) => s.start(visit, randomUUID(), "other", "listen")
};
for (const [name, end] of Object.entries(endsBehind)) {
    test(name + " ends a call whose view is closed", async () => {
        const s = await inCall();
        end(s, await s.open("second.example"));
        assert.deepEqual([s.sockets[0].sent, s.sockets[0].open], [["join", "leave"], false]);
        assert.equal((await s.news).over, true);
        assert.equal(s.membership.call(s.sender, s.key), undefined);
    });
}

test("the community with the call keeps its place among those that stay signed in", async () => {
    const s = await inCall();
    for (let n = 0; n < 20; n++) await s.open(`host${n}.example`);
    assert.equal(s.sockets[0].open, true);
    assert.equal(s.membership.signedIn(s.sender).filter(({ address }) => address === "good.example").length, 1);
});

test("a host that no longer offers voice ends the call when its view opens again", async () => {
    const s = await inCall();
    await s.open("second.example");
    s.state.voice = { version: 2 };
    const back = await s.open();
    assert.equal(s.sockets[0].open, false);
    assert.throws(() => s.start(back, randomUUID(), "lounge", "publish"), /No voice here/);
    s.state.voice = voiceChat;
    await s.open("second.example");
    s.start(await s.open(), randomUUID(), "lounge", "publish");
});

test("the end of the sign-in by the host ends the call as `session`", async () => {
    const s = await inCall();
    await assert.rejects(s.membership.ownership(s.sender, s.visit));
    assert.deepEqual(await s.news, { frames: [], closed: true, status: 401 });
    s.line.connect();
    assert.deepEqual(await s.line.next(), { frames: [], closed: true, status: 401 });
    assert.equal(s.sockets.length, 1);
});

test("the page hears why a member is out, from the socket or from any other request", async () => {
    for (const reason of ["kicked", "banned"]) {
        const s = await inCall();
        s.sockets[0].close(401, reason);
        assert.deepEqual(await s.news, { frames: [], closed: true, status: 401, removal: reason });
        const other = await inCall();
        other.state.refusal = reason;
        await assert.rejects(other.membership.ownership(other.sender, other.visit));
        assert.deepEqual(await other.news, { frames: [], closed: true, status: 401, removal: reason });
    }
    const s = await inCall();
    s.sockets[0].close(503, "kicked");
    assert.deepEqual(await s.news, { frames: [], closed: true, status: 503 }, "only with a 401");
});

test("only a 401 for the socket ends the sign-in too", async () => {
    for (const [status, state] of [[401, "disconnected"], [403, "active"], [503, "active"], [undefined, "active"]]) {
        const s = await inCall();
        s.sockets[0].close(status);
        assert.deepEqual(await s.news, { frames: [], closed: true, ...status && { status } });
        assert.equal(s.membership.status(s.sender, s.visit).state, state, String(status));
    }
});

test("a 401 for the socket keeps what the host said about the end", async () => {
    for (const reason of ["kicked", "banned", undefined]) {
        const s = await inCall();
        s.sockets[0].close(401, reason);
        assert.deepEqual(s.membership.status(s.sender, s.visit), { state: "disconnected", ...reason && { reason } });
    }
});

test("a late 401 of an old sign-in leaves the new one alone", async () => {
    const s = await inCall();
    const [old] = s.sockets, late = old.close;
    await s.membership.signOut(s.sender, s.visit);
    const visit = await s.open();
    late(401, "kicked");
    assert.equal(s.membership.status(s.sender, visit).state, "active");
});

test("a renewed sign-in keeps the call, and the next socket has the new bearer", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const s = await signedIn();
    let answer = () => ({ metadata: { origin: "https://good.example", community_id: "retro", member_id: member, remaining_ms: 900_000 } });
    s.state.renewal = () => answer();
    async function pass(ms) {
        t.mock.timers.tick(ms);
        for (let i = 0; i < 10; i += 1) await setImmediate();
    }
    s.start();
    s.line().connect();
    await pass(10 * 60_000);
    s.line().connect();
    const [first, second] = s.sockets;
    assert.notEqual(first.credential, second.credential);
    assert.match(second.credential, /^[\w-]{43}$/);

    // While the host may have replaced the bearer, none is sent. That is only a lost socket.
    answer = () => { throw new UnavailableResponse("lost"); };
    await pass(10 * 60_000);
    await pass(21_000);
    s.line().connect();
    assert.deepEqual(await s.line().next(), { frames: [], closed: true });
    assert.equal(s.sockets.length, 2);
});
