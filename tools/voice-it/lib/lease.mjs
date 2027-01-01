// The grants that the SFU gets, the lease behind a call, and the host's programs ending, with the real host.
import { sleep, until } from "./util.mjs";

// The lease of a seat, and how long a client can hold on to a seat without its socket, see docs/voice-chat.md.
const LEASE = 60_000;
// The SFU gives up a lost gateway after this long.
const ALONE = 10_000;

export function leaseChecks(kit) {
    const { browsers, fail, faults, hears, join, live, sfu, signaling, state, TONE, transport, waitForSilence } = kit;
    const hearing = (who, tones, ms = 6000) => until(`${who} hearing ${tones.join(" and ") || "nothing"}`, ms, () => hears(who, tones));
    const leave = who => browsers[who].run("await window.voiceClient.leave()");
    const everybodyOut = () => {
        for (const who of ["a", "b", "c"]) browsers[who].release();
        return Promise.all(["a", "b", "c"].map(leave));
    };
    const ended = async who => {
        const { phase, ended: why } = await state(who);
        return `${phase} ${why ?? ""}`;
    };
    async function signedIn(...names) {
        await everybodyOut();
        for (const who of names) {
            const window = signaling().window(who);
            if (signaling().window("owner").act("status").state !== "active") await signaling().restoreOwner();
            if (window.act("status").state !== "active") await window.signIn();
        }
        await signaling().setRights({});
    }
    // No gap in what `who` hears of `other` since `from`.
    async function unbroken(who, other, from) {
        const tracks = await browsers[who].run(`return window.voiceProbe.samples(${from})`);
        const heard = tracks.flatMap(samples => samples.filter(({ db, hz }) => db > -50 && Math.abs(hz - TONE[other]) <= 15)).map(({ at }) => at).sort((one, two) => one - two);
        const gap = Math.max(...heard.map((at, index) => index ? at - heard[index - 1] : 0));
        if (heard.length < 30 || gap > 600) fail(`${who} lost ${other} for ${gap} ms, ${heard.length} readings`);
    }

    // Also right after a restart. The gateway takes no voice decision in its first 95 seconds.
    async function inCall() {
        await signaling().decides();
        // They may still learn from their first try that their sign-in is over.
        await until("a and b being in a call", 40_000, async () => {
            await signedIn("a", "b");
            return await Promise.all([join("a"), join("b")]).then(() => true, error => error.message.split("\n")[0]);
        }, 5000);
        await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
    }
    // When the last packet came to either of two clients that still send.
    async function lastPacket(from) {
        const before = await Promise.all(["a", "b"].map(transport));
        await sleep(600);
        const now = await Promise.all(["a", "b"].map(transport));
        if (now.some(({ state: now }) => now === "none") || now.some(({ sent }, index) => sent - before[index].sent < 5)) fail("a client stopped by itself, so this shows nothing about the host");
        return Math.max(...now.map(({ lastPacketAt }) => lastPacketAt)) - from;
    }

    // The gateway is over, and with it every sign-in. What the client does then, and that one sign-in is enough.
    async function comesBack(what, start) {
        const grants = sfu().opened().length;
        await start();
        // It tries again with a growing delay, and learns that the sign-in is over.
        await Promise.all(["a", "b"].map(who => until(`${who} ending after ${what}`, 45_000, async () => await ended(who) === "idle session" || await ended(who))));
        if (await live("a") || await live("b")) fail(`a microphone is open after ${what}`);
        await Promise.all(["a", "b"].map(who => signaling().window(who).signIn()));
        const from = Date.now();
        // The gateway takes no voice decision in its first 95 seconds.
        await signaling().decides();
        await until(`a and b coming back after ${what}`, 40_000, async () => {
            const results = await Promise.allSettled(["a", "b"].map(async who => (await state(who)).phase === "connected" || join(who)));
            return results.every(({ status }) => status === "fulfilled") || results.find(({ reason }) => reason)?.reason.message.split("\n")[0];
        }, 5000);
        await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
        const fresh = sfu().opened().slice(grants);
        if (fresh.length < 2) fail("the SFU got no new grant");
        return Math.round((Date.now() - from) / 1000);
    }

    return {
        async grant_for_another_room_is_refused() {
            await signedIn("a", "b");
            await Promise.all([join("a"), join("b")]);
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            const { grant, ...open } = sfu().opened().at(-1);
            const ask = more => sfu().ask({ ...open, grant, ...more });
            const wrong = {
                "another channel": await ask(faults.nothing ? {} : { channel_id: "general" }),
                "another community": await ask({ community: "0194ad36-298f-7b7a-aee5-a860e50fef24" }),
                "another origin": await ask({ origin: "https://elsewhere.test" })
            };
            // One letter in the middle of the claims.
            const at = Math.floor(grant.length / 3);
            wrong["changed claims"] = await ask({ grant: grant.slice(0, at) + (grant[at] === "A" ? "B" : "A") + grant.slice(at + 1) });
            const expected = { "another channel": "grant", "another community": "unknown", "another origin": "unknown", "changed claims": "grant" };
            for (const [what, answer] of Object.entries(wrong)) {
                if (answer.type !== "refused" || answer.code !== expected[what]) fail(`a live grant for ${what} got ${answer.code ?? answer.type} instead of ${expected[what]}`);
            }
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            return `a live grant was refused for ${Object.keys(wrong).join(", ")}, and its own call went on`;
        },

        async replayed_old_grant_is_refused() {
            await signedIn("a", "b");
            await Promise.all([join("a"), join("b")]);
            await hearing("b", [TONE.a]);
            const member = signaling().window("a").member.id;
            const claims = ({ grant }) => JSON.parse(Buffer.from(grant.split(".")[1], "base64url").toString());
            const mine = sfu().opened().findLast(open => claims(open).member === member);
            const replay = async when => {
                if (Date.now() > claims(mine).expires_at - 2000) fail(`the grant is over by itself ${when}, so this shows nothing`);
                const { type, code } = await sfu().ask(mine);
                if (type !== "refused" || !["ended", "grant"].includes(code)) fail(`an old grant ${when} got ${code ?? type}`);
                return `${code} ${when}`;
            };
            const said = [await replay("while the seat is live")];
            if (!faults.nothing) await leave("a");
            await waitForSilence("b").catch(error => fail(`the old seat did not end: ${error.message}`));
            said.push(await replay("after leaving"));
            // A new SFU remembers no seat.
            await sfu().kill();
            await sfu().start();
            await sfu().connected();
            said.push(await replay("after a restart of the SFU"));
            return `refused as ${said.join(", ")}`;
        },

        async a_reconnect_uses_a_new_grant() {
            await signedIn("a", "b");
            await Promise.all([join("a"), join("b")]);
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            const before = sfu().opened().length;
            await sfu().kill();
            await until("silence", 4000, async () => (await Promise.all([hears("a", []), hears("b", [])])).every(value => value === true));
            if (!faults.nothing) await sfu().start();
            const from = Date.now();
            await Promise.all([hearing("a", [TONE.b], faults.nothing ? 6000 : 30_000), hearing("b", [TONE.a], faults.nothing ? 6000 : 30_000)]);
            const all = sfu().opened(), fresh = all.slice(before);
            const ids = all.map(({ grant }) => JSON.parse(Buffer.from(grant.split(".")[1], "base64url").toString()).seat_id);
            if (fresh.length < 2) fail(`the SFU got ${fresh.length} new grants instead of 2`);
            if (new Set(all.map(({ grant }) => grant)).size !== all.length || new Set(ids).size !== ids.length) fail("a grant or a seat was used twice");
            if (await live("a") !== 1 || await live("b") !== 1) fail("not exactly one microphone each after the return");
            return `both back ${Date.now() - from} ms after the SFU, nobody clicked, and each grant was for a new seat`;
        },

        // One wait for all that need the whole lease. a's clock is a day ahead, b's a day behind, and c hears nothing more.
        async a_renewed_lease_keeps_the_call() {
            await signedIn("a", "b", "c");
            await Promise.all([["a", 1], ["b", -1], ["c", 1]].map(([who, days]) => browsers[who].run(`window.voiceProbe.shiftClock(${days * 86_400_000})`)));
            try {
                await Promise.all([join("a"), join("b"), join("c")]);
                await Promise.all([hearing("a", [TONE.b, TONE.c]), hearing("b", [TONE.a, TONE.c])]);
                const before = await Promise.all([transport("a"), transport("b")]);
                const from = Date.now();
                // From here on c gets nothing of what the host says, not even the end of its socket.
                signaling().window("c").deaf = !faults.nothing;
                if (faults.nothing) for (const who of ["a", "b"]) signaling().window(who).deaf = true;
                let why = "";
                const over = until("c ending by itself", LEASE + 5000, async () => {
                    why = await ended("c");
                    return !why.startsWith("connected");
                }, 200);
                over.catch(() => {});
                let last = Date.now();
                while (Date.now() - from < LEASE + 15_000) {
                    await sleep(8000);
                    await Promise.all([unbroken("a", "b", last), unbroken("b", "a", last)]);
                    last = Date.now() - 1000;
                }
                const took = await over.catch(error => fail(error.message));
                shared.deaf = { took, why, microphone: await live("c") };
                const after = await Promise.all([transport("a"), transport("b")]);
                if (after.some(({ peers }, index) => peers !== before[index].peers)) fail("somebody had to join again");
                const renewals = ["a", "b"].map(who => signaling().window(who).sockets.at(-1).readies - 1);
                if (Math.min(...renewals) < 2) fail(`only ${renewals.join(" and ")} renewals`);
                shared.skew = Date.now() - from;
                shared.hours = await Promise.all(["a", "b"].map(who => browsers[who].run("return (Date.now() - window.voiceProbe.now()) / 3_600_000")));
                return `both tones for ${Math.round((Date.now() - from) / 1000)} s on the same connections, with ${renewals.join(" and ")} renewals of a lease of ${LEASE / 1000} s`;
            } finally {
                signaling().window("c").deaf = signaling().window("a").deaf = signaling().window("b").deaf = false;
                await Promise.all(["a", "b", "c"].map(who => browsers[who].run("window.voiceProbe.shiftClock(0)")));
            }
        },

        async client_ends_the_call_itself_when_its_lease_runs_out() {
            const { took, why, microphone } = shared.deaf ?? fail("the check before this one measures it, and did not get that far");
            if (took > LEASE + 2000) fail(`the client ended only after ${took} ms`);
            if (took < LEASE / 2 - 2000) fail(`the client ended after ${took} ms, before its lease could run out`);
            if (why !== "waiting expired") fail(`it ended as ${why}, not as expired`);
            if (microphone) fail("its microphone is open afterwards");
            return `after ${Math.round(took / 1000)} s without a word from the host, as expired, and with the microphone closed`;
        },

        async clock_skew_neither_breaks_nor_extends_a_call() {
            if (!shared.skew) fail("the check before the last one measures it, and did not get that far");
            const [ahead, behind] = shared.hours;
            if (Math.round(ahead) !== 24 || Math.round(behind) !== -24) fail(`the clocks were ${ahead} and ${behind} hours wrong, so this shows nothing`);
            return `the clocks of the pages were a day ahead and a day behind: the call went on for ${Math.round(shared.skew / 1000)} s, and the one without an answer ended after ${Math.round(shared.deaf.took / 1000)} s`;
        },

        async losing_the_voice_capability_closes_the_call() {
            await signedIn("a", "b");
            await Promise.all([join("a"), join("b")]);
            await hearing("b", [TONE.a]);
            const window = signaling().window("a");
            window.offered = faults.nothing === true;
            // The plugin reads what the host offers each time a view opens.
            await window.signIn();
            const closed = await until("the microphone closing", 2000, async () => await live("a") === 0).catch(error => fail(error.message));
            await waitForSilence("b");
            await sleep(2000);
            if ((await state("a")).phase !== "idle") fail("a tries to come back");
            if (await join("a").then(() => true, () => false)) fail("a joined a host that offers no voice");
            window.offered = true;
            await window.signIn();
            await join("a");
            return `microphone closed after ${closed} ms, no second try, and a new call once the host offered voice again`;
        },

        async lease_expiry_ends_media_with_the_gateway_stopped() {
            await signedIn("a", "b");
            // Changed clients, which hear nothing and do not stop by themselves.
            await Promise.all(["a", "b"].map(who => browsers[who].run("window.voiceProbe.endless = true")));
            await Promise.all([join("a"), join("b")]);
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            for (const who of ["a", "b"]) browsers[who].hold();
            // The gateway neither closes its link nor says anything.
            const { pid } = signaling();
            process.kill(pid, "SIGSTOP");
            const from = Date.now();
            try {
                await sleep(ALONE + 4000);
                await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]).catch(() => fail("the audio ended before the lease, so this shows something else"));
                await sleep((faults.nothing ? ALONE + 10_000 : LEASE + 2000) - (Date.now() - from));
                const last = await lastPacket(from);
                if (last > LEASE + 1000) fail(`audio went on for ${Math.round(last)} ms`);
                if (Date.now() - from - last < 1000) fail("the audio has not ended");
                return `the last packet came ${Math.round(last / 1000)} s after the gateway stood still, with a lease of ${LEASE / 1000} s, and both clients went on sending`;
            } finally {
                process.kill(pid, "SIGCONT");
                await Promise.all(["a", "b"].map(who => browsers[who].run("window.voiceProbe.endless = false")));
                await everybodyOut();
            }
        },

        async sfu_closes_every_seat_after_losing_the_gateway() {
            await inCall();
            for (const who of ["a", "b"]) browsers[who].hold();
            if (!faults.nothing) await signaling().kill();
            const from = Date.now();
            await sleep(ALONE + 4000);
            const last = await lastPacket(from);
            if (last > ALONE + 1500) fail(`audio went on for ${Math.round(last)} ms after the gateway was gone`);
            if (last < ALONE - 3000) fail(`the audio ended after ${Math.round(last)} ms, so a short interruption would end every call`);
            await everybodyOut();
            await signaling().restart();
            return `the last packet came ${(last / 1000).toFixed(1)} s after the gateway was killed, and ${ALONE / 1000} s are allowed. Both clients went on sending`;
        },

        async a_gateway_restart_ends_the_call_and_a_sign_in_brings_it_back() {
            await inCall();
            await signaling().kill();
            const seconds = await comesBack("a restart of the gateway", () => faults.nothing ? null : signaling().restart());
            return `both clients ended their call as signed out, and ${seconds} s after a new sign-in both tones were back`;
        },

        async a_worker_restart_ends_the_call_and_a_sign_in_brings_it_back() {
            await inCall();
            const from = Date.now();
            if (!faults.nothing) signaling().killWorker();
            await until("the audio ending with the worker", 8000, async () =>
                (await Promise.all([hears("a", []), hears("b", [])])).every(value => value === true)).catch(error => fail(error.message));
            const silent = Date.now() - from;
            const seconds = await comesBack("a restart of the worker", () => null);
            return `silent ${silent} ms after the worker was killed. The gateway started it again, both clients ended as signed out, and ${seconds} s after a new sign-in both tones were back`;
        }
    };
}
// From one check to the two that only look at what it measured.
const shared = {};

export function leaseFaults({ faults, sfu, signaling }) {
    const set = () => {
        faults.nothing = true;
        return () => { delete faults.nothing; };
    };
    const measured = values => () => {
        const before = { ...shared };
        Object.assign(shared, { skew: 80_000, hours: [24, -24], deaf: { took: 58_000, why: "waiting expired", microphone: 0 } }, values);
        return () => { Object.assign(shared, { skew: undefined, hours: undefined, deaf: undefined }, before); };
    };
    return [
        ["grant_for_another_room_is_refused", "the grant is shown for its own room", set, /a live grant for another channel got ended instead of grant/],
        ["replayed_old_grant_is_refused", "the old seat is never given up", set, /the old seat did not end/],
        ["a_reconnect_uses_a_new_grant", "the SFU stays down", () => { set(); return async () => { delete faults.nothing; await sfu().start(); }; }, /hearing 880 did not happen|hearing 440 did not happen/],
        ["a_renewed_lease_keeps_the_call", "a and b hear nothing more from the host, so they know of no renewal", set, /(a lost b|b lost a)/],
        ["client_ends_the_call_itself_when_its_lease_runs_out", "the client goes on for 70 seconds", measured({ deaf: { took: 70_000, why: "waiting expired", microphone: 0 } }), /the client ended only after 70000 ms/],
        ["client_ends_the_call_itself_when_its_lease_runs_out", "the host ended it", measured({ deaf: { took: 58_000, why: "idle session", microphone: 0 } }), /it ended as idle session/],
        ["clock_skew_neither_breaks_nor_extends_a_call", "the clocks are right", measured({ hours: [0, 0] }), /so this shows nothing/],
        ["losing_the_voice_capability_closes_the_call", "the host goes on offering voice", set, /the microphone closing did not happen/],
        ["lease_expiry_ends_media_with_the_gateway_stopped", "the audio has to end long before the lease", set, /the audio has not ended/],
        ["sfu_closes_every_seat_after_losing_the_gateway", "the gateway lives on", set, /audio went on for 1[2-9]\d\d\d ms after the gateway was gone/],
        ["a_gateway_restart_ends_the_call_and_a_sign_in_brings_it_back", "the gateway stays down", () => { set(); return async () => { delete faults.nothing; await signaling().restart(); }; }, /ending after a restart of the gateway did not happen|could not sign in/],
        ["a_worker_restart_ends_the_call_and_a_sign_in_brings_it_back", "the worker lives on", set, /the audio ending with the worker did not happen/]
    ];
}
