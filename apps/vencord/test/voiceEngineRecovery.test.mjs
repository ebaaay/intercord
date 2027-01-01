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

// Loses each new socket at once, and returns the waits before the next ones.
async function losing(world, tries, step = 500) {
    const waits = [];
    for (let i = 0; i < tries && world.state().phase !== "idle"; i += 1) {
        world.wire().give("closed", { reason: "unavailable" });
        const { length } = world.wires;
        let waited = 0;
        while (world.wires.length === length && world.state().phase !== "idle") {
            await world.wait(step);
            waited += step;
        }
        waits.push(waited);
    }
    return waits;
}

test("tries for five minutes with a growing delay, then asks the member", async t => {
    const world = setup(t, { random: () => 0.5 });
    await world.join();
    const waits = await losing(world, 100);
    assert.deepEqual(waits.slice(0, 5), [2000, 4000, 8000, 10_000, 10_000]);
    assert.equal(waits.reduce((sum, wait) => sum + wait), 300_000);
    assert.deepEqual([world.state().phase, world.state().ended], ["idle", "unavailable"]);
    const { length } = world.wires;
    await world.wait(600_000);
    assert.equal(world.wires.length, length);
    world.silent();
    // Joining again starts anew.
    await world.join();
    assert.deepEqual(await losing(world, 2), [2000, 4000]);
});

test("a call that is back for less than a minute has only the rest of the five minutes", async t => {
    const world = setup(t, { random: () => 0.5 });
    await world.connect();
    assert.equal((await losing(world, 20)).length, 20);
    world.wire().ready();
    await world.wait(10_000);
    const waits = await losing(world, 100);
    assert.ok(waits.reduce((sum, wait) => sum + wait) <= 110_000, String(waits));
    assert.equal(world.state().phase, "idle");
});

test("a call that was back for a minute has the whole five minutes again", async t => {
    const world = setup(t, { random: () => 0.5 });
    await world.connect();
    await losing(world, 20);
    world.wire().ready();
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    world.peer().become("connected");
    await world.wait(30_000);
    world.wire().ready({ resumed: true });
    await world.wait(30_000);
    const waits = await losing(world, 100);
    assert.equal(waits.reduce((sum, wait) => sum + wait), 300_000);
});

test("a computer that slept while the call was lost does not bring it back hours later", async t => {
    const world = setup(t), now = t.mock.method(Date, "now", () => 1_000_000);
    await world.connect();
    await losing(world, 1);
    now.mock.mockImplementation(() => 1_000_000 + 7_200_000);
    world.wire().give("closed", { reason: "unavailable" });
    assert.equal(world.state().phase, "idle");
    await world.wait(60_000);
    assert.equal(world.wires.length, 2);
});

test("a computer that slept between two tries makes no other one, and its microphone stays closed", async t => {
    const world = setup(t, { random: () => 0.5 });
    let wall = 1_000_000;
    t.mock.method(Date, "now", () => wall);
    await world.connect();
    await losing(world, 2);
    world.wire().give("closed", { reason: "unavailable" });
    assert.equal(world.state().phase, "waiting");
    // An hour in which neither the timers nor the first clock went on.
    wall += 3_600_000;
    await world.wait(15_000);
    assert.deepEqual([world.state().phase, world.state().ended, world.wires.length, world.captures], ["idle", "unavailable", 3, 1]);
    world.silent();
});

test("a computer that slept before the one try after a change of rights makes none", async t => {
    const world = setup(t, { random: () => 0.5 });
    let wall = 1_000_000;
    t.mock.method(Date, "now", () => wall);
    await world.connect();
    world.wire().give("closed", { reason: "authority" });
    wall += 3_600_000;
    await world.wait(15_000);
    assert.deepEqual([world.state().phase, world.state().ended, world.wires.length, world.captures], ["idle", "authority", 1, 1]);
});

test("a computer that slept for hours in a call does not go on with it", async t => {
    let wall = 1_000_000;
    t.mock.method(Date, "now", () => wall);
    // It hears first from its socket, or from its own count of the lease, or had heard just before.
    const heard = world => world.wait(500);
    for (const hears of [async world => world.wire().drop(), world => world.wait(60_000), heard]) {
        const world = setup(t, { random: () => 0.5 });
        await world.connect();
        if (hears === heard) world.wire().drop();
        wall += 3_600_000;
        await hears(world);
        assert.deepEqual([world.state().phase, world.wires.length, world.captures], ["idle", 1, 1]);
        world.silent();
        await world.wait(60_000);
        assert.equal(world.wires.length, 1);
        mock.timers.reset();
    }
    // A short sleep ends nothing.
    const world = setup(t, { random: () => 0.5 });
    await world.connect();
    wall += 200_000;
    world.wire().drop();
    await world.wait(500);
    assert.deepEqual([world.wires.length, world.state().phase], [2, "reconnecting"]);
});

test("a hundred clients that lose the same host come back apart", async t => {
    const first = [], later = [];
    for (let i = 0; i < 100; i += 1) {
        const world = setup(t, { random: () => i / 100 });
        await world.join();
        const waits = await losing(world, 4, 100);
        first.push(waits[0]);
        later.push(waits[3]);
        world.engine.leave();
        mock.timers.reset();
    }
    const most = waits => Math.max(...waits.map(one => waits.filter(two => two >= one && two < one + 1000).length));
    assert.ok(most(first) <= 51, `${most(first)} first tries in one second`);
    assert.ok(most(later) <= 11, `${most(later)} later tries in one second`);
});

test("the microphone stays closed until there is a seat again, and mute and deafen stay as they were", async t => {
    const world = setup(t);
    await world.connect();
    world.engine.setMuted(true);
    world.engine.setDeafened(true);
    await losing(world, 12);
    world.silent();
    assert.equal(world.captures, 1);
    // Also a change while there is no seat.
    world.engine.setDeafened(false);
    await losing(world, 1);
    const [join] = world.wire().sent;
    assert.deepEqual([join.channel_id, join.muted, join.deafened, join.takeover, join.resume], ["lounge", true, false, false, false]);
    world.wire().ready();
    await settle();
    assert.equal(world.captures, 2);
    assert.equal(world.mic().enabled, false, "muted");
});

// What the member, the app and the host can do while the call waits for its next try.
for (const [what, end, left] of [
    ["the member leaves", world => world.engine.leave()], ["a call in Discord", world => world.engine.leave("discord"), "discord"],
    ["a sign-in that is over", world => world.wire().drop(401), "session"], ["no right to the channel", world => world.wire().drop(403), "denied"],
    ["a lost right", world => world.wire().give("closed", { reason: "denied" }), "denied"],
    ["a call from another device", world => world.wire().give("closed", { reason: "replaced" }), "replaced"],
    ["a full room", world => world.wire().give("closed", { reason: "full" }), "full"],
    ["a host without voice", world => world.wire().drop(404), "unsupported"]
]) {
    test(`${what} ends the tries to come back at once`, async t => {
        const world = setup(t);
        await world.connect();
        await losing(world, 5);
        end(world);
        assert.deepEqual([world.state().phase, world.state().ended], ["idle", left]);
        const { length } = world.wires;
        await world.wait(400_000);
        assert.equal(world.wires.length, length);
        assert.equal(world.captures, 1);
        world.silent();
    });
}

test("only a call that the member was in is coming back", async t => {
    const world = setup(t);
    await world.join();
    await losing(world, 2);
    assert.equal(world.state().returning, false);
    world.engine.leave();
    await world.connect();
    assert.equal(world.state().returning, false);
    world.states.length = 0;
    await losing(world, 3);
    assert.deepEqual([...new Set(world.states.map(({ phase, returning }) => `${phase} ${returning}`))], ["waiting true", "joining true"]);
    world.wire().ready();
    await settle();
    world.wire().give("answer", { sdp: "v=0\r\n" });
    world.peer().become("connected");
    assert.deepEqual([world.state().phase, world.state().returning], ["connected", false]);
    world.wire().give("closed", { reason: "denied" });
    assert.equal(world.state().returning, false);
    await world.join();
    await losing(world, 1);
    assert.equal(world.state().returning, false, "another call");
});

test("leaving between two tries ends them", async t => {
    for (const reason of [undefined, "discord"]) {
        const world = setup(t);
        await world.connect();
        await losing(world, 3);
        world.wire().give("closed", { reason: "unavailable" });
        assert.equal(world.state().phase, "waiting");
        world.engine.leave(reason);
        const { length } = world.wires;
        await world.wait(400_000);
        assert.deepEqual([world.wires.length, world.state().phase, world.captures], [length, "idle", 1]);
        mock.timers.reset();
    }
});

test("another room ends the tries for the first one", async t => {
    const world = setup(t);
    await world.connect();
    await losing(world, 3);
    world.wire().give("closed", { reason: "unavailable" });
    void world.engine.join("attic", "listen");
    await settle();
    const { length } = world.wires;
    await world.wait(9000);
    assert.equal(world.wires.length, length);
    assert.equal(world.wire().sent[0].channel_id, "attic");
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
    assert.deepEqual(await times(1), [500, 450, 3000, 3000]);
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
