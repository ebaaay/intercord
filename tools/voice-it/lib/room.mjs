// A full room, its slots, who speaks, and two devices of one member, with the real host.
import { sleep, strangeReadings, until } from "./util.mjs";

// Far from each other, from those of a, b and c, and from their overtones.
const TONES = [520, 600, 700, 760, 960, 1040, 1120, 1200, 1400, 1480, 1560, 1640, 1720, 1800, 1900, 2000];
const name = index => `s${index}`;
// A room has at most this many who speak, and this many in all.
const SPEAKERS = 16, PEOPLE = 64;

export function roomChecks(kit) {
    const { browsers, fail, faults, hears, join, live, signaling, state, TONE, transport } = kit;
    const hearing = (who, tones, ms = 6000) => until(`${who} hearing ${tones.join(" and ") || "nothing"}`, ms, () => hears(who, tones));
    const leave = who => browsers[who].run("await window.voiceClient.leave()");
    const crowd = (call, ...values) => browsers.c.run(`return await window.voiceCrowd.${call}(${values.map(value => JSON.stringify(value)).join()})`);
    const everybodyOut = async () => {
        await Promise.all([...["a", "b", "c"].map(leave), crowd("leaveAll")]);
        await browsers.a.run("await window.voiceClient.setMuted(false)");
    };
    const phase = (who, wanted, ms) => until(`${who} being ${wanted}`, ms, async () => {
        const now = await state(who);
        return now.phase === wanted || `${now.phase} ${now.ended ?? ""}`;
    });
    // In a full room: exactly these tones, each in one slot and nothing else there. Sixteen calls in one browser leave gaps
    // in the sound, so unlike hears() this does not ask for a whole second without one.
    const sounding = (who, tones, ms = 8000) => until(`${who} hearing ${tones.join(" and ")} in a full room`, ms, async () => {
        const slots = await browsers[who].run("return window.voiceProbe.slots(window.voiceProbe.now() - 600)");
        const heard = slots.map(samples => samples.filter(({ db }) => db > -50)).filter(samples => samples.length);
        const named = heard.map(samples => tones.find(tone => samples.length >= 4 && samples.every(({ hz }) => Math.abs(hz - tone) <= 15)));
        if (named.length === tones.length && new Set(named).size === tones.length && !named.includes(undefined)) return true;
        return heard.map(samples => `${samples.at(-1).hz} Hz`).join(" and ") || "silence";
    });
    // a and b, and as many of the crowd as there is room for, all muted.
    async function fill() {
        await everybodyOut();
        await signaling().setRights({});
        const names = Array.from({ length: SPEAKERS - 2 }, (_, index) => name(index));
        // Also a, b and c, which two of the checks above have made devices of one member.
        await Promise.all(["a", "b", "c", ...names, "late", "later"].map(one => signaling().createWindow(one)));
        await Promise.all([join("a"), join("b")]);
        // One sound less for everybody.
        await browsers.a.run("await window.voiceClient.setMuted(true)");
        for (let at = 0; at < names.length; at += 5) {
            await Promise.all(names.slice(at, at + 5).map((one, index) => crowd("join", one, TONES[at + index], true)));
        }
        await until("a seeing everybody", 5000, async () => (await state("a")).participants.length === SPEAKERS);
        return names;
    }
    const member = who => signaling().window(who).member.id;

    return {
        async speaking_indicators_follow_the_audio() {
            await everybodyOut();
            await signaling().setRights({});
            await Promise.all([join("a"), join("b"), join("c")]);
            const shown = (who, wanted, ms = 2500) => until(`b seeing ${wanted ? "" : "no longer "}that ${who} speaks`, ms,
                async () => (await state("b")).speaking.includes(member(who)) === wanted);
            await Promise.all([shown("a", true, 5000), shown("c", true, 5000)]);
            await browsers.a.run(`await window.voiceClient.setMuted(${!faults.nothing})`);
            const off = await shown("a", false);
            if (!(await state("b")).speaking.includes(member("c"))) fail("c, who goes on speaking, is not shown any more");
            await browsers.a.run("await window.voiceClient.setMuted(false)");
            return `gone ${off} ms after a mute and back ${await shown("a", true)} ms after it, while c was shown all the time`;
        },

        async a_second_join_replaces_the_earlier_seat() {
            await everybodyOut();
            await signaling().setRights({});
            await signaling().createWindow("a");
            await signaling().createWindow("c", faults.nothing ? undefined : signaling().window("a").member);
            await Promise.all([join("a"), join("b")]);
            await hearing("b", [TONE.a]);
            const before = await transport("b");
            await join("c");
            await until("a closing", 2000, async () => (await state("a")).ended === "replaced").catch(() => fail("the call on the first device goes on"));
            if (await live("a") !== 0) fail("the microphone of the first device is still open");
            await hearing("b", [TONE.c]);
            await sleep(5000);
            if ((await state("a")).phase !== "idle") fail("the first device came back by itself");
            const { participants } = await state("b");
            if (participants.length !== 2) fail(`b sees ${participants.length} people instead of 2`);
            if ((await transport("b")).peers !== before.peers) fail("b had to join again");
            await hearing("b", [TONE.c]);
            return "the first device stopped and stayed out, and b went on with the second one";
        },

        async an_automatic_retry_never_takes_the_seat_of_another_device() {
            await everybodyOut();
            await signaling().createWindow("a");
            await signaling().createWindow("c", signaling().window("a").member);
            await Promise.all([join("a"), join("b")]);
            await hearing("b", [TONE.a]);
            const { line, sockets } = signaling().window("a");
            line.down = true;
            line.cut();
            // Ten seconds without the line, and the client starts to ask for a new seat.
            await phase("a", "waiting", 14_000);
            await join("c");
            await hearing("b", [TONE.c]);
            if (faults.nothing) await leave("c");
            const count = sockets.length;
            line.down = false;
            await until("a asking again", 40_000, () => sockets.length > count && sockets.at(-1).closed !== undefined || sockets.at(-1).readies > 0);
            if (sockets.at(-1).readies) fail("the retry got a seat");
            if (sockets.at(-1).joined !== "fresh" || sockets.at(-1).closed !== "replaced") fail(`the retry ended as ${sockets.at(-1).closed}`);
            await phase("a", "idle", 2000);
            if ((await state("c")).phase !== "connected") fail("the other device lost its call");
            await hearing("b", [TONE.c]);
            return "the retry was refused as replaced and a gave up, and the other device went on";
        },

        async a_full_room_refuses_the_next_one() {
            await fill();
            const refusal = await join("c").then(() => "it joined", error => error.message.split("\n")[0]);
            if (!/the call ended: full/.test(refusal)) fail(`speaker ${SPEAKERS + 1} was not refused: ${refusal}`);
            if (await live("c") !== 0) fail("the microphone is open after the refusal");
            await sleep(2500);
            if ((await state("c")).phase !== "idle") fail("the refused client tries again by itself");
            await join("c", { seat: "listen" });
            // Members without audio. The host counts a seat from its first answer on, and they have ten seconds to offer.
            const wanted = PEOPLE - SPEAKERS - 1 - (faults.nothing ? 1 : 0);
            const names = Array.from({ length: wanted + 1 }, (_, index) => `listener-${index}`);
            for (let at = 0; at < names.length; at += 8) await Promise.all(names.slice(at, at + 8).map(one => signaling().createWindow(one)));
            const started = Date.now();
            const seats = names.slice(0, wanted).map(one => signaling().knock(one, { seat: "listen" }));
            const answers = await Promise.all(seats.map(({ answer }) => answer));
            if (answers.some(said => said !== "ready")) fail(`${answers.filter(said => said !== "ready").length} of ${wanted} listeners were refused: ${[...new Set(answers)].join()}`);
            const last = signaling().knock(names.at(-1), { seat: "listen" });
            const said = await last.answer;
            const took = Date.now() - started;
            if (said !== "full") fail(`person ${PEOPLE + 1} got ${said} instead of full`);
            if (took > 9000) fail("the listeners took so long that the first of them may be gone");
            for (const { close } of seats) close();
            const after = signaling().knock(names.at(-1), { seat: "listen" });
            await until("a place once somebody has left", 2000, async () => await after.answer === "ready" || await after.answer);
            after.close();
            return `speaker ${SPEAKERS + 1} and person ${PEOPLE + 1} were refused as full, a listener fitted beside ${SPEAKERS} speakers, and a place was free again at once`;
        },

        async a_full_room_reuses_slots_correctly() {
            const names = await fill();
            const slots = async () => new Map((await state("a")).participants.map(entry => [entry.member, entry.slot]));
            // Every speaker, a few at a time, sounds in the slot that carries the name.
            const speakers = [...names.map((one, index) => [one, TONES[index]])];
            async function everyoneInPlace(list) {
                for (let at = 0; at < list.length; at += 3) {
                    const some = list.slice(at, at + 3);
                    await Promise.all(some.map(([one]) => crowd("mute", one, false)));
                    await sounding("a", [TONE.b, ...some.map(([, tone]) => tone)]);
                    const [where, heard] = [await slots(), await browsers.a.run("return window.voiceProbe.slots(window.voiceProbe.now() - 500)")];
                    for (const [one, tone] of some) {
                        const slot = heard.findIndex(samples => samples.some(({ db, hz }) => db > -50 && Math.abs(hz - tone) <= 15));
                        const named = where.get(member(one));
                        if (slot !== (faults.nothing ? named + 1 : named)) fail(`${one} sounds in slot ${slot}, and the gateway names slot ${named}`);
                    }
                    await Promise.all(some.map(([one]) => crowd("mute", one, true)));
                }
            }
            await everyoneInPlace(speakers);
            const first = await slots();
            // Twice as many come and go as there are free slots.
            const gone = names.slice(0, 2);
            const freed = gone.map(one => first.get(member(one)));
            await Promise.all(gone.map(one => crowd("leave", one)));
            await until("a seeing them go", 3000, async () => (await state("a")).participants.length === SPEAKERS - 2);
            await sleep(2500);
            await Promise.all(gone.map(one => crowd("join", one, TONES[names.indexOf(one)], true)));
            await until("everybody having a slot again", 6000, async () => {
                const now = await slots();
                return gone.every(one => now.get(member(one)) !== null && now.get(member(one)) !== undefined);
            });
            const second = await slots();
            const reused = gone.filter(one => freed.includes(second.get(member(one))));
            if (!reused.length) fail("nobody got a slot that somebody else had left, so this shows nothing");
            await everyoneInPlace(speakers.slice(0, 4));
            return `${speakers.length} speakers each sounded in their own slot, and after two came back ${reused.length} of them sounded in a slot that was used before`;
        },

        async a_freed_slot_never_plays_another_speaker() {
            const names = await fill();
            const leaving = names.slice(0, 2), staying = names[2];
            const tones = new Map([...names.map((one, index) => [member(one), TONES[index]]), [member("b"), TONE.b], [member("late"), TONES[14]]]);
            await Promise.all([...leaving, staying].map(one => crowd("mute", one, false)));
            await sounding("a", [TONE.b, ...[...leaving, staying].map(one => tones.get(member(one)))]);
            const freed = new Map((await state("a")).participants.filter(entry => leaving.some(one => member(one) === entry.member)).map(entry => [entry.slot, entry.member]));
            await browsers.a.run("window.voiceClient.record()");
            // Both stop in the middle of a word, and two others start to speak at once.
            // From before they leave. Later, a slow answer would make the pause of two seconds look shorter than it was.
            const left = Date.now();
            await Promise.all(leaving.map(one => crowd("leave", one)));
            tones.set(member("later"), TONES[15]);
            await Promise.all([crowd("join", "late", TONES[14], false), crowd("join", "later", TONES[15], false)]);
            await sounding("a", [TONE.b, tones.get(member(staying)), TONES[14], TONES[15]], 10_000);
            // The page may still wait for the name of the newest one, and is silent until then.
            await sleep(1000);
            const log = await browsers.a.run("return window.voiceClient.recorded()");
            if (faults.nothing) for (const reading of log) if (freed.has(reading.slot) && reading.holder) reading.holder = member(staying);
            // What the page plays, by the name that it shows for the slot. The raw track may be ahead of the name.
            const played = log.filter(({ db, silent }) => db > -50 && !silent);
            const voices = [TONE.b, ...[...leaving, staying, "late", "later"].map(one => tones.get(member(one)))];
            const { starts, wrong } = strangeReadings(played, tones, voices);
            // Everything in that slot around it, to tell a voice from a fault of the measurement.
            const around = wrong && log.filter(({ slot, at }) => slot === wrong.slot && Math.abs(at - wrong.at) <= 400)
                .map(({ at, hz, db, silent }) => `${at - wrong.at} ms ${hz} Hz ${db} dB${silent ? " silent" : ""}`).join(", ");
            if (wrong) fail(`slot ${wrong.slot} played ${wrong.hz} Hz ${wrong.at - left} ms after the two left, while it ${wrong.holder ? `had the name of somebody else, with ${tones.get(wrong.holder)} Hz` : "belonged to nobody"}. Around it: ${around}`);
            const again = new Set(played.filter(({ slot, holder }) => freed.has(slot) && holder !== freed.get(slot)).map(({ slot }) => slot));
            if (!again.size) fail("no freed slot was used again, so this shows nothing");
            // When the next sound came into a slot that had just been left.
            const waits = [...again].map(slot => played.find(reading => reading.slot === slot && reading.holder !== freed.get(slot)).at - left);
            if (Math.min(...waits) < 1900) fail(`a freed slot carried somebody else after ${Math.min(...waits)} ms`);
            return `${played.length} readings with sound, each under the right name, apart from ${starts.length} where a tone began (${starts.map(({ hz, holder }) => `${hz} for ${tones.get(holder)} Hz`).join(", ")}). ${again.size} freed slots carried somebody else, the first ${Math.min(...waits)} ms after the end`;
        }
    };
}

export function roomFaults({ faults }) {
    const set = () => {
        faults.nothing = true;
        return () => { delete faults.nothing; };
    };
    return [
        ["speaking_indicators_follow_the_audio", "the mute button does nothing", set, /no longer that a speaks did not happen/],
        ["a_second_join_replaces_the_earlier_seat", "the second device belongs to another member", set, /the call on the first device goes on/],
        ["an_automatic_retry_never_takes_the_seat_of_another_device", "the other device has left", set, /the retry got a seat/],
        ["a_full_room_refuses_the_next_one", "one place is free", set, /person 65 got ready instead of full/],
        ["a_full_room_reuses_slots_correctly", "the slots are counted from 1", set, /sounds in slot \d+, and the gateway names slot \d+/],
        ["a_freed_slot_never_plays_another_speaker", "the page shows another name for the slot", set, /had the name of somebody else/]
    ];
}
