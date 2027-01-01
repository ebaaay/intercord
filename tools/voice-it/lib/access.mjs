// Who may join a call, and every way to lose the right to it, with the real host. Client a is the one that it happens
// to, a new member each time. b and c are the others, and must not notice.
import { randomBytes } from "node:crypto";
import { sleep, until } from "./util.mjs";

const ROOM = "voice-it";
const SPARE = "spare";
// Everyone may see the channel. Only the holders of a role may use it.
const SEE = [10];
const TALK = [20, 21];

export function accessChecks(kit) {
    const { browsers, fail, faults, hears, join, live, PACKET_LIMIT, REMOVAL_LIMIT, signaling, state, TONE, transport } = kit;
    const silent = async (name, tones, ms = 4000) => await until(`${name} hearing ${tones.length ? tones.join(" and ") : "nothing"}`, ms, () => hears(name, tones));
    const rights = (more = {}) => signaling().setRights({
        everyone: SEE, roles: { guest: TALK, staff: TALK }, holders: { guest: ["a"], staff: ["b", "c"] }, ...more
    });
    // Like a member who has never been here. What the last one lost cannot help or hurt this one.
    async function newcomer(more) {
        browsers.a.release();
        await browsers.a.run("await window.voiceClient.leave()");
        signaling().window("a").line.release();
        signaling().window("a").line.down = false;
        await signaling().createWindow("a");
        await rights(more);
        return signaling().window("a");
    }
    let settled = false;
    async function others() {
        browsers.a.release();
        await browsers.a.run("await window.voiceClient.leave()");
        const now = await Promise.all(["b", "c"].map(state));
        if (!settled || now.some(({ phase }) => phase !== "connected")) {
            await rights();
            await Promise.all([join("b"), join("c")]);
            settled = true;
        }
        await Promise.all([silent("b", [TONE.c], 8000), silent("c", [TONE.b], 8000)]);
    }

    // ---- who may join ----

    // Both the plugin and a client that asks without it.
    async function refused(why, expected, knock = {}) {
        const { answer, close } = signaling().knock("a", knock);
        const said = await answer;
        close();
        if (!expected.includes(said)) fail(`${why}: a changed client got ${said} instead of ${expected.join(" or ")}`);
        return said;
    }
    async function cannotJoin(why, expected = ["denied"], knock = {}) {
        await refused(why, expected, knock);
        const outcome = await join("a").then(() => "it joined", error => error.message.split("\n")[0]);
        if (!/the call ended: (denied|session|unsupported)/.test(outcome)) fail(`${why}: the plugin's client was not refused: ${outcome}`);
        if (await live("a") !== 0) fail(`${why}: the microphone is open after the refusal`);
        // Neither of the two that are in the room ever saw it.
        for (const name of ["b", "c"]) {
            if ((await state(name)).participants.length !== 2) fail(`${why}: ${name} sees somebody else in the room`);
        }
    }
    const given = more => faults.give ? {} : more;

    const entries = {
        async join_is_denied_after_role_loss() {
            await others();
            await newcomer();
            await join("a");
            await silent("b", [TONE.a, TONE.c], 6000);
            await browsers.a.run("await window.voiceClient.leave()");
            await rights(given({ holders: { staff: ["b", "c"] } }));
            await cannotJoin("without the role");
            await rights();
            await join("a").catch(error => fail(`a could not join with the role again: ${error.message}`));
            return "joined with the role, refused without it, joined again with it. Also with a changed client";
        },

        async join_is_denied_after_channel_deny() {
            await others();
            const names = { [10]: "view the channel", [20]: "connect" };
            for (const right of [10, 20]) {
                await newcomer(given({ deny: { [ROOM]: { guest: [right] } } }));
                await cannotJoin(`without the right to ${names[right]}`);
            }
            return `refused without the right to ${Object.values(names).join(" and without the right to ")}`;
        },

        async a_listen_seat_cannot_publish() {
            await others();
            await newcomer(given({ deny: { [ROOM]: { guest: [21] } } }));
            await refused("without the right to speak", ["denied"], { seat: "publish" });
            // The plugin asks for a seat to listen then.
            await join("a", { seat: "listen" });
            await silent("a", [TONE.b, TONE.c], 6000);
            await Promise.all([silent("b", [TONE.c]), silent("c", [TONE.b])]);
            if (await live("a") !== 0) fail("a listener's microphone is open");
            const sent = (await transport("a")).sent;
            if (sent) fail(`a listener sent ${sent} packets`);
            // An offer that sends, in a seat that may only listen.
            const { sdp } = await browsers.b.run("return window.voiceProbe.offered()");
            const changed = signaling().knock("a", { seat: "listen" });
            if (await changed.answer !== "ready") fail("a changed client could not listen");
            changed.send("offer", { sdp });
            const end = await until("the end of a seat that sends without the right", 5000, () => changed.ended() === "protocol" || changed.ended()).catch(error => fail(error.message));
            await until("a alone with its changed client", 3000, async () => (await state("b")).participants.length === 2);
            await Promise.all([silent("b", [TONE.c]), silent("c", [TONE.b])]);
            return `heard both, sent nothing, and an offer to send ended the seat after ${end} ms`;
        },

        async strangers_and_other_communities_are_refused() {
            await others();
            const window = await newcomer();
            await refused("with an invented bearer", faults.give ? [] : [401], { bearer: randomBytes(32).toString("base64url") });
            await refused("with no bearer worth the name", [401], { bearer: "a" });
            await refused("in another community", [404], { community: "0194ad36-298f-7b7a-aee5-a860e50fef24" });
            await refused("in a text channel", ["denied"], { channel: "general" });
            await refused("in a channel that does not exist", ["denied"], { channel: "nowhere" });
            // The same member with the right words gets in, so the refusals are about the words.
            const { answer, close } = signaling().knock("a");
            if (await answer !== "ready") fail("a member with every right was refused as well");
            close();
            const { bearer } = window;
            void window.act("signOut");
            await until("the host forgetting the sign-in", 3000, async () => {
                const late = signaling().knock("a", { bearer });
                const said = await late.answer;
                late.close();
                return said === 401 || said;
            });
            return "401 for an invented and a signed-out bearer, 404 for another community, denied in a text channel and an unknown one";
        }
    };

    // ---- losing the right ----

    // Each ends the right of client a and resolves with the host's answer. `back` says what a changed client hears when
    // it asks again.
    const ways = {
        kick: { end: () => signaling().moderate("a", "kick"), back: [401] },
        ban: { end: () => signaling().moderate("a", "ban"), back: [401] },
        timeout: { end: () => signaling().moderate("a", "timeout", { seconds: 600 }), back: ["denied"] },
        role: { end: () => rights({ holders: { staff: ["b", "c"] } }), back: ["denied"] },
        "the right to speak": { end: () => rights({ deny: { [ROOM]: { guest: [21] } } }), back: ["denied"] },
        "the right to connect": { end: () => rights({ deny: { [ROOM]: { guest: [20] } } }), back: ["denied"] },
        "the right to see the channel": { end: () => rights({ deny: { [ROOM]: { guest: [10] } } }), back: ["denied"] },
        "leaving the community": { end: () => signaling().window("a").act("leave"), back: [401] },
        // The host lets go of the seat, whatever the page goes on sending. The member may come back.
        "leaving the call": { end: () => signaling().window("a").endCall(), back: ["ready"] },
        "signing out": { end: () => signaling().window("a").act("signOut"), back: [401] }
    };

    // What the seat is doing when the right goes. Each returns what has to happen afterwards.
    const moments = {
        // The page never hears of it and goes on sending, as a changed client would.
        async talking() {
            browsers.a.hold();
        },
        // The line is gone, and the gateway holds the seat.
        async held(window) {
            browsers.a.hold();
            window.line.down = true;
            window.line.cut();
            await sleep(300);
        },
        // The client has asked for its seat again, and has no answer yet.
        async resuming(window) {
            const count = window.sockets.length;
            window.line.cut();
            window.line.hold();
            await until("a asking for its seat again", 4000, () => window.sockets.length > count && window.sockets.at(-1).joined === "resume");
            await sleep(100);
        },
        // The same before its first answer.
        async joining(window) {
            window.line.hold();
            const count = window.sockets.length;
            void join("a").catch(() => {});
            await until("a asking for a seat", 4000, () => window.sockets.length > count && window.sockets.at(-1).joined === "fresh");
            await sleep(100);
        }
    };

    async function lose(what, when) {
        const { end, back } = ways[what];
        await others();
        const window = await newcomer();
        // Before the sign-in is gone here as well.
        const { bearer } = window;
        const inCall = when !== "joining";
        if (inCall) {
            await join("a");
            await Promise.all([silent("a", [TONE.b, TONE.c], 6000), silent("b", [TONE.a, TONE.c], 6000), silent("c", [TONE.a, TONE.b], 6000)]);
        }
        const before = await Promise.all(["a", "b", "c"].map(transport));
        await moments[when](window);
        const where = `${what}, ${when}`;
        const asked = Date.now();
        if (!faults.nothingHappens) await end();
        const answered = Date.now();
        if (faults.throwsOutB) await signaling().remove("b");
        await sleep(2500);
        const after = await Promise.all(["a", "b", "c"].map(transport));
        const delays = [];
        if (inCall) {
            if (when !== "resuming" && after[0].sent - before[0].sent < 25) fail(`${where}: a stopped sending by itself, so this shows nothing about the host`);
            // Everything that reaches a comes from the two others, so its last packet is the end for both of them.
            if (after[0].state !== "none") {
                const delay = after[0].lastPacketAt - answered;
                if (Math.abs(delay) > 8000) fail(`${where}: the last packet time at a is not usable`);
                if (delay > PACKET_LIMIT) fail(`${where}: a still got audio ${Math.round(delay)} ms after the answer`);
                delays.push(Math.round(delay));
            }
        }
        // The others hear each other without a gap, and nobody else from the limit on.
        for (const [name, other] of [["b", "c"], ["c", "b"]]) {
            const tracks = await browsers[name].run(`return window.voiceProbe.samples(${asked})`);
            const heard = tone => tracks.flatMap(samples => samples.filter(sample => sample.db > -70 && Math.abs(sample.hz - tone) <= 15));
            const late = Math.max(0, ...heard(TONE.a).map(({ at }) => at - answered));
            if (inCall && late > REMOVAL_LIMIT) fail(`${where}: ${name} still heard a ${late} ms after the answer`);
            if (!inCall && heard(TONE.a).length) fail(`${where}: ${name} heard a`);
            if (inCall) delays.push(late);
            const steady = heard(TONE[other]);
            const gap = Math.max(...steady.map(({ at }, index) => at - (steady[index - 1]?.at ?? asked)));
            if (steady.length < 30 || gap > 400) fail(`${where}: ${name} lost ${other}: ${steady.length} readings, longest gap ${gap} ms`);
        }
        if (after.slice(1).some(({ peers }, index) => peers !== before[index + 1].peers)) fail(`${where}: somebody else had to join again`);
        for (const name of ["b", "c"]) {
            if ((await state(name)).participants.length !== 2) fail(`${where}: ${name} still sees a in the room`);
        }
        const { answer, close } = signaling().knock("a", { bearer });
        const said = await answer;
        close();
        if (!back.includes(said)) fail(`${where}: joining again got ${said} instead of ${back.join(" or ")}`);
        // What the client hears once it hears anything again.
        window.line.release();
        window.line.down = false;
        if (when === "joining" || when === "resuming") {
            await until(`${where}: the client ending`, 8000, async () => await live("a") === 0 || (await state("a")).phase);
            if ((await state("a")).phase === "connected") fail(`${where}: the client is in the call`);
        }
        return { took: answered - asked, last: Math.max(...delays) };
    }

    const loses = (...list) => async () => {
        const all = [];
        for (const what of list) {
            // What differs between them is the worker's decision. The rest is the same code, so only the first one of
            // a check goes through every moment.
            for (const when of what === list[0] && what !== "leaving the call" ? Object.keys(moments) : ["talking"]) all.push({ what, when, ...await lose(what, when) });
        }
        const inCall = all.filter(({ last }) => Number.isFinite(last));
        return `${all.map(({ what, when }) => `${what} ${when}`).join(", ")}: answers after at most ${Math.max(...all.map(({ took }) => took))} ms, ` +
            `last sound ${Math.max(...inCall.map(({ last }) => last))} ms after them. ${list[0] === "leaving the call" ? "" : "Joining again was refused, and "}b and c heard each other all the time`;
    };

    return {
        ...entries,
        kick_ends_media: loses("kick"),
        ban_ends_media: loses("ban"),
        timeout_ends_media: loses("timeout"),
        role_loss_ends_media: loses("role"),
        channel_deny_ends_media: loses("the right to connect", "the right to speak", "the right to see the channel"),
        leaving_the_call_ends_media: loses("leaving the call"),
        leaving_the_community_ends_media: loses("leaving the community"),
        session_revoke_ends_media: loses("signing out"),

        async channel_removal_ends_media() {
            await signaling().setChannels([ROOM, SPARE]);
            await newcomer();
            settled = false;
            await Promise.all([join("a", { channel: SPARE }), join("b", { channel: SPARE }), join("c")]);
            await Promise.all([silent("a", [TONE.b], 6000), silent("b", [TONE.a], 6000), silent("c", [])]);
            const bystander = await transport("c");
            for (const name of ["a", "b"]) browsers[name].hold();
            if (!faults.nothingHappens) await signaling().setChannels([ROOM]);
            const answered = Date.now();
            await sleep(2500);
            const delays = [];
            for (const name of ["a", "b"]) {
                const delay = (await transport(name)).lastPacketAt - answered;
                if (delay > PACKET_LIMIT) fail(`${name} still got audio ${Math.round(delay)} ms after the answer`);
                delays.push(Math.round(delay));
            }
            for (const name of ["a", "b"]) browsers[name].release();
            await refused("in the removed channel", ["denied"], { channel: SPARE });
            if ((await transport("c")).peers !== bystander.peers || (await state("c")).phase !== "connected") fail("the call in the other channel ended too");
            await join("b");
            await Promise.all([silent("b", [TONE.c], 6000), silent("c", [TONE.b], 6000)]);
            return `last packets ${delays.join(" and ")} ms after the answer. The call in the other channel went on, and b came into it`;
        },

        async revocation_during_an_admission_leaves_no_seat() {
            await others();
            // New members, so that no earlier kick or limit matters.
            const names = Array.from({ length: 12 }, (_, index) => `racer-${index}`);
            await Promise.all(names.map(name => signaling().createWindow(name)));
            await rights({ holders: { guest: names, staff: ["b", "c"] } });
            const { sdp } = await browsers.b.run("return window.voiceProbe.offered()");
            let seated = 0;
            for (const [index, name] of names.entries()) {
                const ms = Math.floor(index / 2) * 8;
                const kind = index % 4 < 2 ? "kick" : "ban";
                const remove = async () => { if (!faults.nothingHappens) await signaling().moderate(name, kind); };
                // By turns the removal and the question come first.
                let removed = null;
                if (index % 2) {
                    removed = remove();
                    await sleep(ms);
                }
                const racer = signaling().knock(name);
                void racer.answer.then(said => { if (said === "ready") racer.send("offer", { sdp }); });
                if (!removed) await sleep(ms);
                await (removed ?? remove());
                const where = `a member who asked ${ms} ms ${index % 2 ? "after" : "before"} the ${kind}`;
                // A refusal can still be on its way. A seat would stay.
                let refusal = null;
                void racer.answer.then(said => { refusal = said; });
                await until("the end", 2000, () => racer.ended() !== null || refusal === 401)
                    .catch(() => fail(`${where} still has a seat: ${racer.said.map(({ type }) => type).join() || "no answer"}`));
                if (racer.said.some(({ type }) => type === "ready")) seated += 1;
                racer.close();
                // The gateway tells a room of changes at most every 250 ms.
                await until("b alone with c", 1000, async () => (await state("b")).participants.length === 2).catch(() => fail(`b still sees ${where}`));
            }
            if (seated === 0 || seated === names.length) fail(`${seated} of ${names.length} had a seat before their removal, so this shows only one order`);
            await Promise.all([silent("b", [TONE.c]), silent("c", [TONE.b])]);
            return `${names.length} members removed up to ${(names.length / 2 - 1) * 8} ms before or after they asked: ${seated} had a seat for a moment and ${names.length - seated} never got one. None kept it`;
        },

        async unrelated_community_changes_keep_the_call() {
            await others();
            await newcomer();
            await signaling().createWindow("passer-by");
            await join("a");
            await silent("a", [TONE.b, TONE.c], 6000);
            const before = await Promise.all(["a", "b", "c"].map(transport));
            const count = signaling().window("a").sockets.length;
            const from = Date.now();
            const changes = {
                "another channel's topic": () => signaling().setChannels([ROOM], "news"),
                // Not the one that another check removes: the host takes the ID of a removed channel only once.
                "a new voice channel": () => signaling().setChannels([ROOM, "another"], "news"),
                "a new role for somebody else": () => rights({ roles: { guest: TALK, staff: TALK, other: [13] }, holders: { guest: ["a"], staff: ["b", "c"], other: ["passer-by"] } }),
                "a deny for somebody else": () => rights({ roles: { guest: TALK, staff: TALK, other: [13] }, holders: { guest: ["a"], staff: ["b", "c"], other: ["passer-by"] }, deny: { [ROOM]: { other: [20] } } }),
                "a timeout of somebody else": () => signaling().moderate("passer-by", "timeout", { seconds: 60 }),
                "a kick of somebody else": () => signaling().moderate("passer-by", "kick"),
                "one of two equal roles gone": () => rights({ roles: { guest: TALK, staff: TALK }, holders: { guest: ["a"], staff: ["a", "b", "c"] } }).then(() => rights({ holders: { staff: ["a", "b", "c"] } })),
                ...faults.nothingHappens && { "a kick of a": () => signaling().remove("a") }
            };
            for (const change of Object.values(changes)) {
                await change();
                await sleep(300);
            }
            await sleep(1500);
            for (const [name, tones] of [["a", ["b", "c"]], ["b", ["a", "c"]], ["c", ["a", "b"]]]) {
                const tracks = await browsers[name].run(`return window.voiceProbe.samples(${from})`);
                for (const other of tones) {
                    const heard = tracks.flatMap(samples => samples.filter(sample => sample.db > -50 && Math.abs(sample.hz - TONE[other]) <= 15)).map(({ at }) => at).sort((one, two) => one - two);
                    const gap = Math.max(...heard.map((at, index) => at - (heard[index - 1] ?? from)), Date.now() - (heard.at(-1) ?? 0));
                    if (heard.length < 40 || gap > 600) fail(`${name} lost ${other}: ${heard.length} readings, longest gap ${gap} ms`);
                }
            }
            const after = await Promise.all(["a", "b", "c"].map(transport));
            if (after.some(({ peers }, index) => peers !== before[index].peers)) fail("somebody had to join again");
            if (signaling().window("a").sockets.length !== count) fail("a had to open another socket");
            return `${Object.keys(changes).join(", ")}: all three went on hearing the two others on the same connections`;
        }
    };
}

// Break one thing for each check, see breakEach in run.mjs.
export function accessFaults({ faults, signaling }) {
    const set = (name, value = true) => () => {
        faults[name] = value;
        return () => { delete faults[name]; };
    };
    const nothing = "the host saves nothing, although it answers";
    return [
        ["join_is_denied_after_role_loss", "the role is not taken away", set("give"), /without the role: a changed client got ready/],
        ["join_is_denied_after_channel_deny", "the channel denies nothing", set("give"), /without the right to view the channel: a changed client got ready/],
        ["a_listen_seat_cannot_publish", "the right to speak is not taken away", set("give"), /without the right to speak: a changed client got ready/],
        ["strangers_and_other_communities_are_refused", "401 is not what the check wants", set("give"), /with an invented bearer: a changed client got 401/],
        ...["kick", "ban", "timeout", "role_loss", "channel_deny", "leaving_the_call", "leaving_the_community", "session_revoke"]
            .map(way => [`${way}_ends_media`, nothing, set("nothingHappens"), /still got audio [2-9]\d\d\d ms after the answer/]),
        ["kick_ends_media", "it also throws b out", () => {
            set("throwsOutB")();
            return async () => { delete faults.throwsOutB; await signaling().createWindow("b"); };
        }, /(b lost c|c lost b)/],
        ["channel_removal_ends_media", nothing, () => {
            set("nothingHappens")();
            return async () => { delete faults.nothingHappens; await signaling().setChannels([ROOM]); };
        }, /a still got audio [2-9]\d\d\d ms after the answer/],
        ["revocation_during_an_admission_leaves_no_seat", nothing, set("nothingHappens"), /still has a seat/],
        ["unrelated_community_changes_keep_the_call", "one of the changes is about a", set("nothingHappens"), /lost a|lost b/]
    ];
}
