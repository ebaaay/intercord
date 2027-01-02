// Which TURN addresses reach the page. The names are answered here, no packet leaves the test.
import assert from "node:assert/strict";
import dns from "node:dns";
import { isIP } from "node:net";
import test, { mock } from "node:test";

import "./desktopFixture.mjs";
import { createVoiceLine } from "../plugin/voiceBridge.ts";
import { parseVoiceSignalJson } from "../plugin/voiceSignal.ts";
const { createTurnCheck } = await import("../plugin/voiceTurn.ts");
const { createMemberRoute } = await import("../plugin/memberRoute.ts");

const { turnLookup } = createMemberRoute("https://signin.example", {});
const udp = host => `turn:${host}:3478?transport=udp`, tcp = host => `turn:${host}:3478?transport=tcp`, tls = host => `turns:${host}:5349?transport=tcp`;
const settle = async () => { for (let i = 0; i < 20; i += 1) await null; };

/** Answers each name from `names`: addresses, an error, or nothing at all. Literal addresses answer themselves. */
function resolver(t, names) {
    const asked = [], open = [];
    t.mock.method(dns, "lookup", (host, _options, done) => {
        asked.push(host);
        const answer = names[host] ?? (isIP(host) ? [host] : new Error("ENOTFOUND"));
        const reply = (found = answer) => found instanceof Error ? done(found) : done(null, found.map(address => ({ address, family: isIP(address) })));
        if (answer === "never") open.push(reply);
        else queueMicrotask(reply);
    });
    return { asked, open };
}

test("the page gets checked addresses for turn: and the checked name for turns:", async t => {
    const { asked } = resolver(t, { "turn.example": ["1.1.1.1", "2606:4700::1111", "1.0.0.1"] });
    const urls = await createTurnCheck(turnLookup)([udp("turn.example"), tcp("turn.example"), tls("turn.example")]);
    assert.deepEqual(urls, [udp("1.1.1.1"), udp("[2606:4700::1111]"), tcp("1.1.1.1"), tcp("[2606:4700::1111]"), tls("turn.example")]);
    assert.deepEqual(asked, ["turn.example"]);
});

test("no address of the member's own network or machine gets through, in any form", async t => {
    const inside = [
        "127.0.0.1", "10.77.0.1", "192.168.1.1", "172.16.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fe80::1%eth0",
        "fc00::1", "fd12::1", "::ffff:192.168.1.1", "::ffff:c0a8:101", "::192.168.1.1", "64:ff9b::c0a8:101", "64:ff9b:1::1", "2002:c0a8:101::1", "2001::1", "ff02::1"
    ];
    for (const address of inside) for (const found of [[address], ["1.1.1.1", address], [address, "1.1.1.1"]]) {
        resolver(t, { "turn.example": found });
        assert.deepEqual(await createTurnCheck(turnLookup)([udp("turn.example"), tls("turn.example")]), [], found.join());
        mock.restoreAll();
        t.mock.restoreAll();
    }
    // The system reads these spellings as addresses too.
    resolver(t, { "127.1": ["127.0.0.1"], "0x7f000001": ["127.0.0.1"], localhost: ["127.0.0.1"], router: ["192.168.1.1"], "1.1": ["1.0.0.1"] });
    const check = createTurnCheck(turnLookup);
    for (const host of ["127.1", "0x7f000001", "localhost", "router", "192.168.1.1"]) assert.deepEqual(await check([udp(host), tls(host)]), [], host);
    assert.deepEqual(await check([udp("1.1")]), [udp("1.0.0.1")]);
});

test("an address that comes with an error does not count", async () => {
    const check = createTurnCheck((_host, _options, done) => done(new Error("no"), [{ address: "1.1.1.1", family: 4 }]));
    assert.deepEqual(await check([udp("turn.example"), tls("turn.example")]), []);
});

test("one bad name leaves the others, and two names for one address give one URL", async t => {
    resolver(t, { good: ["1.1.1.1"], same: ["1.1.1.1"], bad: ["10.0.0.1"] });
    assert.deepEqual(await createTurnCheck(turnLookup)([udp("bad"), udp("good"), udp("same"), tls("bad")]), [udp("1.1.1.1")]);
});

test("a name that answers differently later gives the page nothing new that is not public", async t => {
    const names = { "turn.example": ["1.1.1.1"] };
    resolver(t, names);
    const check = createTurnCheck(turnLookup), urls = [udp("turn.example"), tls("turn.example")];
    assert.deepEqual(await check(urls), [udp("1.1.1.1"), tls("turn.example")]);
    // The address from before is still a checked one. The name is not.
    for (const answer of [["192.168.1.1"], new Error("EAI_AGAIN")]) {
        names["turn.example"] = answer;
        assert.deepEqual(await check(urls), [udp("1.1.1.1")]);
    }
    names["turn.example"] = ["1.0.0.1"];
    assert.deepEqual(await check(urls), [udp("1.0.0.1"), tls("turn.example")]);
    // Another call knows nothing of it.
    names["turn.example"] = ["192.168.1.1"];
    assert.deepEqual(await createTurnCheck(turnLookup)(urls), []);
});

test("a lookup that never ends gives up after three seconds and does not pile up", async t => {
    mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => mock.timers.reset());
    const names = Object.fromEntries("abcde".split("").map(name => [name, "never"]));
    const { asked, open } = resolver(t, { ...names, fine: ["1.1.1.1"] });
    const check = createTurnCheck(turnLookup);
    const waits = [check([udp("a"), udp("b")]), check([udp("a"), udp("c")]), check([udp("d"), udp("e")])];
    await settle();
    assert.deepEqual(asked, ["a", "b", "c", "d"]);
    assert.deepEqual(await check([udp("fine")]), []);
    mock.timers.tick(2999);
    let over = false;
    waits[0].then(() => { over = true; });
    await settle();
    assert.equal(over, false);
    mock.timers.tick(1);
    assert.deepEqual(await Promise.all(waits), [[], [], []]);
    for (const reply of open) reply(["1.1.1.1"]);
    await settle();
    assert.deepEqual(await check([udp("fine")]), [udp("1.1.1.1")]);
});

const turn = { urls: [udp("turn.example")], username: "1798300000:label", credential: "c2FtcGxlLWNyZWRlbnRpYWw=", expires_in_ms: 50_000 };

// One call whose checks end when the test says so.
function call(t) {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    t.after(() => mock.timers.reset());
    const checks = [], sent = [];
    let handlers, seq = 0, closed = 0;
    const line = createVoiceLine("lounge", "publish", given => {
        handlers = given;
        seq = 0;
        return { send: text => sent.push(JSON.parse(text).type), close: () => { closed += 1; } };
    }, urls => new Promise((resolve, reject) => checks.push({ urls, resolve, reject })));
    line.connect();
    line.send(JSON.stringify({ version: 1, seq: 1, type: "join", channel_id: "lounge", seat: "publish", muted: false, deafened: false, takeover: true, resume: false }));
    return {
        line, checks, sent, closed: () => closed, drop: status => handlers.close(status),
        give(type, fields) { handlers.message(JSON.stringify({ version: 1, seq: seq += 1, type, ...fields })); },
        ready() { this.give("ready", { expires_in_ms: 60_000, resumed: false, resume_token: "r".repeat(42) + "A", turn }); },
        // As the page reads them, which checks their numbers.
        async news(from = 1) {
            const { frames, ...rest } = await line.next();
            return { ...rest, frames: frames.map((text, at) => parseVoiceSignalJson(text, "gateway", from + at, true)) };
        }
    };
}

test("a ready waits for its check, everything after it waits too, and the lease counts the wait", async t => {
    const c = call(t);
    c.ready();
    c.give("speaking", { members: [] });
    c.ready();
    const news = c.news();
    await settle();
    assert.deepEqual(c.checks.map(({ urls }) => urls), [turn.urls]);
    mock.timers.tick(1500);
    c.checks[0].resolve([udp("1.1.1.1"), udp("[2606:4700::1111]")]);
    const { frames } = await news;
    assert.deepEqual(frames.map(({ type }) => type), ["ready", "speaking"]);
    assert.deepEqual([frames[0].expires_in_ms, frames[0].turn.expires_in_ms, frames[0].turn.urls], [58_500, 48_500, [udp("1.1.1.1"), udp("[2606:4700::1111]")]]);
    const second = c.news(3);
    c.checks[1].resolve([udp("1.1.1.1")]);
    assert.deepEqual((await second).frames.map(({ type }) => type), ["ready"]);
});

test("without an address that counts the socket is lost, and the page never sees the ready", async t => {
    for (const end of [check => check.resolve([]), check => check.reject(new Error("no"))]) {
        const c = call(t);
        c.ready();
        end(c.checks[0]);
        await settle();
        assert.deepEqual(await c.news(), { frames: [], closed: true });
        assert.equal(c.closed(), 1);
        mock.timers.reset();
    }
});

test("leaving, a lost socket and the end of the seat wait for no lookup", async t => {
    const left = call(t);
    left.ready();
    left.line.stop();
    assert.deepEqual(left.sent, ["join", "leave"]);
    assert.deepEqual(await left.news(), { frames: [], closed: true, over: true });
    left.checks[0].resolve([udp("1.1.1.1")]);
    await settle();
    assert.deepEqual(await left.news(), { frames: [], closed: true, over: true });
    mock.timers.reset();

    const lost = call(t);
    lost.ready();
    lost.drop(401);
    assert.deepEqual(await lost.news(), { frames: [], closed: true, status: 401 });
    mock.timers.reset();

    // The numbers must still fit, or the page would end the call for another reason.
    const kicked = call(t);
    kicked.give("speaking", { members: [] });
    kicked.ready();
    kicked.give("speaking", { members: [] });
    kicked.give("closed", { reason: "authority" });
    assert.deepEqual((await kicked.news()).frames.map(({ type, reason }) => reason ?? type), ["speaking", "authority"]);
    kicked.checks[0].resolve([udp("1.1.1.1")]);
    await settle();
    kicked.drop();
    assert.deepEqual(await kicked.news(), { frames: [], closed: true });
});

test("an old check never reaches the next socket of the same call", async t => {
    const c = call(t);
    c.ready();
    c.line.connect();
    c.checks[0].resolve([udp("1.1.1.1")]);
    c.give("speaking", { members: [] });
    assert.deepEqual((await c.news()).frames.map(({ type }) => type), ["speaking"]);
});

test("frames that wait for a check count towards the limits", async t => {
    const c = call(t);
    c.ready();
    for (let i = 0; i < 255; i += 1) c.give("speaking", { members: [] });
    assert.equal(c.closed(), 0);
    c.give("speaking", { members: [] });
    assert.equal(c.closed(), 1);
    mock.timers.reset();

    // Also after the page has taken what came before them.
    const big = call(t), sdp = "a=x\r\n".repeat(5000);
    big.give("speaking", { members: [] });
    big.ready();
    for (let i = 0; i < 15; i += 1) big.give("answer", { sdp });
    assert.equal((await big.news()).frames.length, 1);
    for (let i = 0; i < 14; i += 1) big.give("answer", { sdp });
    assert.equal(big.closed(), 0);
    big.give("answer", { sdp });
    assert.equal(big.closed(), 1);
});

test("only the page's decoder takes an IPv6 address, and only for turn:", () => {
    const frame = urls => JSON.stringify({ version: 1, seq: 1, type: "ready", expires_in_ms: 60_000, resumed: false, resume_token: "r".repeat(42) + "A", turn: { ...turn, urls } });
    const good = frame([udp("[2606:4700::1111]")]);
    assert.equal(parseVoiceSignalJson(good, "gateway", 1, true).type, "ready");
    assert.throws(() => parseVoiceSignalJson(good, "gateway", 1));
    // Four URLs of the host, each with an address of both families.
    const most = Array.from({ length: 8 }, (_, i) => udp(`1.1.1.${i}`));
    assert.equal(parseVoiceSignalJson(frame(most), "gateway", 1, true).type, "ready");
    assert.throws(() => parseVoiceSignalJson(frame(most), "gateway", 1));
    assert.throws(() => parseVoiceSignalJson(frame([...most, udp("1.1.2.1")]), "gateway", 1, true));
    for (const url of [tls("[2606:4700::1111]"), udp("[turn.example]"), udp("2606:4700::1111")]) assert.throws(() => parseVoiceSignalJson(frame([url]), "gateway", 1, true), url);
});
