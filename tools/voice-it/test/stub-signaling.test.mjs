import test from "node:test";
import assert from "node:assert/strict";
import createSignaling from "../parts/stub-signaling.mjs";

const answer = { sdp: "v=0\r\n", hears: [], heard_by: [] };
const settle = () => new Promise(setImmediate);
const create = control => createSignaling({
    turnSecret: "fixture", turnUrls: ["turn:turn.example.org:3478?transport=udp"]
}, { control });

function connect(signaling) {
    const frames = [];
    let closes = 0, seq = 0;
    const connection = signaling.connect({ user: "alice", send: text => frames.push(JSON.parse(text)), closed: () => { closes += 1; } });
    const send = (type, fields) => connection.receive(JSON.stringify({ version: 1, seq: ++seq, type, ...fields }));
    return {
        frames, send, get closes() { return closes; }, close: connection.close,
        token: () => frames.find(frame => frame.type === "ready").resume_token,
        join: (resume = false, channel_id = "voice", seat = "publish") =>
            send("join", { channel_id, seat, muted: false, deafened: false, takeover: !resume, resume }),
        offer: () => send("offer", { sdp: answer.sdp })
    };
}

test("a resume takes only its own seat, held or not, and the old socket cannot touch it", async t => {
    const removed = [], flags = [];
    let admitted = 0;
    const signaling = create({
        admit: async () => { admitted += 1; return answer; },
        remove: async seat => { removed.push(seat); },
        set: async (_, muted) => { flags.push(muted); }
    });
    await signaling.start();
    t.after(() => signaling.kill());
    const owner = connect(signaling);
    owner.join();
    await settle();
    const early = connect(signaling);
    early.join(owner.token());
    await settle();
    assert.deepEqual([early.frames, early.closes, owner.closes], [[], 1, 0], "No resume before the first answer");
    owner.offer();
    await settle();
    assert.ok(owner.frames.some(frame => frame.type === "answer"));

    const token = owner.token();
    for (const [room, seat, drop, key = token] of [
        ["other", "publish", false], ["voice", "listen", false], ["voice", "publish", false, "x".repeat(42) + "A"],
        ["other", "publish", true], ["voice", "listen", false], ["voice", "publish", false, "x".repeat(42) + "A"]
    ]) {
        if (drop) owner.close();
        const before = owner.closes;
        const requester = connect(signaling);
        requester.join(key, room, seat);
        await settle();
        assert.deepEqual(requester.frames.map(({ type, reason }) => [type, reason]), [["closed", "replaced"]]);
        assert.equal(requester.closes, 1);
        assert.equal(owner.closes, before);
        assert.deepEqual(removed, []);
    }

    const resumed = connect(signaling);
    resumed.join(token);
    await settle();
    assert.deepEqual(resumed.frames.map(frame => frame.type), ["ready", "participants", "speaking"]);
    assert.equal(resumed.frames[0].resumed, true);

    const newest = connect(signaling);
    newest.join(token);
    await settle();
    assert.deepEqual(newest.frames.map(frame => frame.type), ["ready", "participants", "speaking"]);
    assert.equal(resumed.frames.at(-1).reason, "replaced");
    assert.equal(resumed.closes, 1);
    const told = newest.frames.length, sets = flags.length;
    resumed.send("mute", { muted: true });
    resumed.send("leave");
    resumed.close();
    await settle();
    assert.equal(newest.frames.length, told);
    assert.equal(newest.closes, 0);
    assert.equal(flags.length, sets);
    assert.deepEqual([admitted, removed], [1, []]);
    newest.send("mute", { muted: true });
    await settle();
    assert.equal(newest.frames.at(-1).set[0].muted, true);
});

test("an admission that succeeds after the browser disconnects is closed again", async t => {
    const began = Promise.withResolvers(), mayFinish = Promise.withResolvers();
    const live = new Set(), closes = [];
    const signaling = create({
        async admit(seat) {
            began.resolve(seat);
            await mayFinish.promise;
            live.add(seat);
            return answer;
        },
        async remove(seat) { closes.push(seat); live.delete(seat); }
    });
    await signaling.start();
    t.after(() => signaling.kill());
    const browser = connect(signaling);
    browser.join();
    browser.offer();
    const seat = await began.promise;
    browser.close();
    await settle();
    assert.deepEqual(closes, [seat]);
    mayFinish.resolve();
    await settle();
    assert.deepEqual([...live], []);
    assert.deepEqual(closes, [seat, seat]);
    assert.ok(!browser.frames.some(frame => frame.type === "answer"));
});
