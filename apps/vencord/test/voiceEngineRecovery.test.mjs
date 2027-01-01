import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { BO, ME, person, resumeToken, settle, setup, turn } from "./voiceEngineFixture.mjs";

for (const [reason, retried] of Object.entries({
    leave: false, session: false, denied: false, full: false, replaced: false, protocol: false,
    expired: true, unavailable: true, authority: true
})) {
    test(`"${reason}" stops the microphone and the connection at once and ${retried ? "tries" : "never tries"} again`, async t => {
        const world = setup(t);
        await world.connect();
        world.wire().give("speaking", { members: [BO] });
        assert.deepEqual([...world.state().speaking], [BO]);
        // The microphone first, whatever happens to the connection afterwards.
        const { close } = world.peer();
        world.peer().close = function () {
            assert.equal(world.mic().readyState, "ended");
            close.call(this);
        };
        world.wire().give("closed", { reason });
        world.silent();
        assert.equal(world.state().participants.size + world.state().speaking.size, 0);
        assert.equal(world.state().ended, reason);
        assert.equal(world.state().phase, retried ? "waiting" : "idle");
        await world.wait(5000);
        assert.equal(world.wires.length, retried ? 2 : 1);
        if (retried) {
            const [join] = world.wire().sent;
            assert.equal(join.takeover, false);
            assert.equal(join.resume, false);
        }
    });
}

test("a second loss of rights waits for the member", async t => {
    const world = setup(t);
    await world.connect();
    world.wire().give("closed", { reason: "authority" });
    await world.wait(500);
    world.wire().give("closed", { reason: "authority" });
    world.silent();
    await world.wait(120_000);
    assert.equal(world.wires.length, 2);
    assert.equal(world.state().phase, "idle");
});

test("tries ten times with a growing delay, then asks the member", async t => {
    const world = setup(t);
    await world.join();
    const waits = [];
    for (let i = 0; i < 11; i += 1) {
        world.wire().give("closed", { reason: "unavailable" });
        const { length } = world.wires;
        let waited = 0;
        while (world.wires.length === length && waited < 60_000) {
            await world.wait(500);
            waited += 500;
        }
        waits.push(waited);
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000, 60_000]);
    assert.equal(world.state().phase, "idle");
    world.silent();
});

test("a resumed socket does not claim sound while the media path is down", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.peer().become("failed");
    world.wire().drop();
    await world.wait(500);
    world.wire().ready({ resumed: true });
    await settle();
    assert.equal(world.state().phase, "reconnecting");
    world.peer().become("connected");
    assert.equal(world.state().phase, "connected");
});

test("only a steady minute gives the retries back", async t => {
    const world = setup(t);
    const delay = async () => {
        world.wire().give("closed", { reason: "unavailable" });
        const { length } = world.wires;
        let waited = 0;
        while (world.wires.length === length && waited < 60_000) {
            await world.wait(500);
            waited += 500;
        }
        return waited;
    };
    await world.connect();
    const steady = async ms => {
        world.wire().ready();
        await settle();
        world.wire().give("answer", { sdp: "v=0\r\n" });
        world.peer().become("connected");
        await world.wait(30_000);
        world.wire().ready({ resumed: true });
        await world.wait(ms - 30_000);
    };
    assert.equal(await delay(), 1000);
    await steady(59_999);
    assert.equal(await delay(), 2000);
    await steady(60_000);
    assert.equal(await delay(), 1000);
});

test("a resume that brings a new seat rebuilds the connection with the same microphone", async t => {
    const world = setup(t);
    await world.connect();
    const [old] = world.peers;
    world.wire().drop();
    await world.wait(500);
    world.wire().ready();
    await settle();
    assert.equal(old.connectionState, "closed");
    assert.deepEqual(world.playbacks.map(({ stopped }) => stopped), [...Array(16).fill(true), ...Array(16).fill(false)]);
    assert.equal(world.peers.length, 2);
    assert.equal(world.captures, 1);
    assert.equal(world.state().participants.size, 0);
    assert.deepEqual(world.wire().types(), ["join", "offer", "candidate"]);
});

test("a socket lost before the first answer cannot be resumed", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready();
    await settle();
    world.wire().drop();
    world.silent();
    assert.equal(world.state().phase, "waiting");
    await world.wait(1000);
    assert.equal(world.wires.length, 2);
    assert.equal(world.wire().sent[0].resume, false);
});

test("a lost answer to an ICE restart is asked for again after the resume", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.engine.networkChanged();
    await settle();
    assert.equal(world.wire().types().at(-2), "offer");
    world.wire().drop();
    await world.wait(500);
    world.wire().ready({ resumed: true });
    await settle();
    assert.deepEqual(world.wire().types(), ["join", "offer", "candidate"]);
    assert.equal(world.peers.length, 1);
    assert.deepEqual(world.peer().offers, [undefined, { iceRestart: true }, { iceRestart: true }]);
});

test("a lost media path restarts ICE with the newest relay password and keeps its distance", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(1000);
    world.wire().ready({ resumed: true, turn: { ...turn, username: "1798300060:next" } });
    world.peer().become("disconnected");
    assert.equal(world.state().phase, "reconnecting");
    await world.wait(4999);
    assert.equal(world.peer().offers.length, 1, "Six seconds must lie between two offers");
    await world.wait(1);
    assert.equal(world.peer().offers.length, 2);
    assert.equal(world.peer().configurations.at(-1).iceServers[0].username, "1798300060:next");
    world.wire().give("answer", { sdp: "v=0\r\n" });
    world.peer().become("connected");
    assert.equal(world.state().phase, "connected");
});

test("only an interruption of two seconds restarts ICE", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.peer().become("disconnected");
    await world.wait(1999);
    world.peer().become("connected");
    await world.wait(5000);
    assert.equal(world.peer().offers.length, 1);
    world.peer().become("disconnected");
    await world.wait(1999);
    assert.equal(world.peer().offers.length, 1);
    await world.wait(1);
    assert.equal(world.peer().offers.length, 2);
});

test("media that never connects ends the seat", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready();
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await world.wait(19_999);
    assert.equal(world.state().phase, "joining");
    await world.wait(1);
    world.silent();
    assert.equal(world.state().ended, "unavailable");
});

test("renews at half the lease, and ends the call itself when the lease runs out", async t => {
    const world = setup(t);
    await world.connect();
    const renewals = () => world.wire().types().filter(type => type === "renew").length;
    await world.wait(29_999);
    assert.equal(renewals(), 0);
    await world.wait(1);
    assert.equal(renewals(), 1);
    await world.wait(15_000);
    assert.equal(renewals(), 2, "An unanswered renewal is repeated after 15 seconds");
    world.wire().ready({ resumed: true });
    await world.wait(59_999);
    assert.equal(world.state().phase, "connected");
    await world.wait(1);
    world.silent();
    assert.equal(world.state().ended, "expired");
});

test("the first join cannot be answered with a kept seat", async t => {
    const world = setup(t);
    await world.join();
    world.wire().ready({ resumed: true });
    assert.equal(world.state().ended, "protocol");
});

test("after leaving nothing arrives, retries or plays", async t => {
    const world = setup(t);
    await world.connect();
    const wire = world.wire();
    world.engine.leave();
    assert.equal(wire.types().at(-1), "leave");
    world.silent();
    wire.give("closed", { reason: "unavailable" });
    wire.drop();
    await world.wait(120_000);
    assert.equal(world.wires.length, 1);
    assert.equal(world.state().phase, "idle");
    assert.equal(world.state().ended, undefined);
});

test("an ICE restart never ends a connection that stays up", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.engine.networkChanged();
    await settle();
    assert.equal(world.peer().offers.length, 2);
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await world.wait(25_000);
    assert.equal(world.state().phase, "connected");
    // If the restart breaks it after all, the deadline counts from there.
    world.peer().become("failed");
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    await world.wait(19_999);
    assert.equal(world.state().phase, "reconnecting");
    await world.wait(1);
    world.silent();
});

test("a connection that heals while a restart waits is left alone", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(1000);
    world.peer().become("disconnected");
    await world.wait(2100);
    world.peer().become("connected");
    await world.wait(30_000);
    assert.equal(world.peer().offers.length, 1);
    assert.equal(world.state().phase, "connected");
});

test("a healed connection still repeats an offer that never got its answer", async t => {
    const world = setup(t);
    await world.connect();
    await world.wait(6000);
    world.peer().become("failed");
    await settle();
    assert.equal(world.peer().offers.length, 2);
    world.wire().drop();
    world.peer().become("connected");
    await world.wait(500);
    world.wire().ready({ resumed: true });
    await settle();
    assert.equal(world.peer().offers.length, 3);
});

test("a socket that fails while leaving stops nothing from stopping", async t => {
    const world = setup(t, { sendFails: ({ type }) => type === "leave" });
    await world.connect();
    world.engine.leave();
    world.silent();
    assert.ok(world.wire().closed);
    assert.equal(world.state().phase, "idle");
    await world.connect();
    void world.engine.join("games", "publish");
    await settle();
    assert.equal(world.wire().sent[0].channel_id, "games");
    assert.equal(world.streams.filter(track => track.readyState === "live").length, 1);
});

test("a socket that fails while sending counts as lost", async t => {
    const world = setup(t, { sendFails: ({ type }) => type === "mute" });
    await world.connect();
    world.engine.setMuted(true);
    assert.equal(world.mic().enabled, false);
    await settle();
    assert.equal(world.state().phase, "reconnecting");
    assert.equal(world.state().microphone, true);
    await world.wait(500);
    assert.equal(world.wires.length, 2);
    const [{ resume, muted }] = world.wire().sent;
    assert.deepEqual({ resume, muted }, { resume: resumeToken, muted: true });
});

test("leaving from inside a notice opens nothing afterwards", async t => {
    for (const when of [({ phase }) => phase === "joining", ({ microphone }) => microphone]) {
        let once = true;
        const world = setup(t, { changed(snapshot, { engine }) {
            if (!once || !when(snapshot)) return;
            once = false;
            engine.leave();
        } });
        await world.join();
        world.silent();
        assert.equal(world.wires.length, 0);
        assert.equal(world.captures, when({ phase: "joining" }) ? 0 : 1);
        assert.equal(world.state().phase, "idle");
        mock.timers.reset();
    }
});

test("a device that cannot be opened leaves the working one in use", async t => {
    const world = setup(t, { capture: async count => { if (count > 1) throw new Error("busy"); } });
    await world.connect();
    await world.engine.changeMicrophone();
    assert.equal(world.state().microphone, true);
    assert.equal(world.state().error.message, "busy");
});

test("a listener never gets a microphone by choosing a device", async t => {
    const world = setup(t);
    await world.connect("listen");
    await world.engine.changeMicrophone();
    assert.equal(world.captures, 0);
});

test("an old socket has no say any more", async t => {
    const world = setup(t);
    await world.connect();
    const [old] = world.wires;
    old.drop();
    await world.wait(500);
    world.wire().ready({ resumed: true });
    world.wire().give("participants", { set: [person(ME, null), person(BO, 0)], left: [] });
    old.give("closed", { reason: "replaced" });
    old.raw("nonsense");
    old.drop(401);
    assert.equal(world.state().phase, "connected");
    assert.equal(world.wires.length, 2);
});

test("no ready within ten seconds ends the attempt, no answer ends the seat", async t => {
    const world = setup(t);
    await world.join();
    await world.wait(9999);
    assert.equal(world.state().phase, "joining");
    await world.wait(1);
    world.silent();
    assert.equal(world.state().ended, "unavailable");
    await world.wait(1000);
    world.wire().ready();
    await settle();
    await world.wait(9999);
    assert.equal(world.state().phase, "joining");
    await world.wait(1);
    world.silent();
});

test("every delay has its random part", async t => {
    const times = async random => {
        const world = setup(t, { random: () => random });
        const until = async () => {
            const { length } = world.wires;
            let waited = 0;
            while (world.wires.length === length && waited < 60_000) {
                await world.wait(50);
                waited += 50;
            }
            return waited;
        };
        await world.connect();
        world.wire().drop();
        const resumes = [await until()];
        world.wire().drop();
        resumes.push(await until());
        world.wire().give("closed", { reason: "unavailable" });
        const retry = await until();
        world.wire().give("closed", { reason: "authority" });
        const authority = await until();
        world.engine.leave();
        mock.timers.reset();
        return [...resumes, retry, authority];
    };
    assert.deepEqual(await times(0), [50, 150, 1000, 500]);
    assert.deepEqual(await times(1), [500, 450, 1500, 3000]);
});

test("a host that resumes and drops again at once gets no flood of sockets", async t => {
    const world = setup(t, { random: () => 0.5 });
    await world.connect();
    world.wire().drop();
    for (let i = 0; i < 300; i += 1) {
        await world.wait(100);
        const wire = world.wire();
        if (wire.closed || !wire.sent[0]?.resume) continue;
        wire.ready({ resumed: true });
        wire.drop();
    }
    assert.ok(world.wires.length > 8 && world.wires.length < 18, `${world.wires.length} sockets in 30 seconds`);
});

test("ten steady seconds make the next resume quick again", async t => {
    const world = setup(t, { random: () => 0.5 });
    await world.connect();
    const lose = async () => {
        world.wire().drop();
        const { length } = world.wires;
        let waited = 0;
        while (world.wires.length === length) {
            await world.wait(50);
            waited += 50;
        }
        world.wire().ready({ resumed: true });
        return waited;
    };
    assert.equal(await lose(), 250);
    assert.equal(await lose(), 300);
    assert.equal(await lose(), 1200);
    await world.wait(10_000);
    assert.equal(await lose(), 250);
});
