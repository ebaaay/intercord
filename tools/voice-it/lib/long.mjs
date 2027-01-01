// One call for longer than anything in it lasts by itself, with the real host.
import { sleep, until } from "./util.mjs";

const MINUTE = 60_000;
// What has to be renewed during a call, in minutes: a lease lasts 1, a permission at the relay 5, a relay and its channel
// 10, and a sign-in 15. The client renews the sign-in 5 to 6 minutes before its end. So after 16 minutes each of them
// has been renewed at least once and would be over without that.
const SIGN_IN = 15 * MINUTE;
const LONG = 16 * MINUTE;

export function longChecks(kit) {
    const { browsers, fail, faults, hears, join, live, signaling, state, TONE, transport } = kit;
    const hearing = (who, tones, ms = 6000) => until(`${who} hearing ${tones.join(" and ") || "nothing"}`, ms, () => hears(who, tones));
    const shared = {};

    return {
        async a_long_call_stays_up() {
            await Promise.all([signaling().createWindow("a"), signaling().createWindow("b")]);
            const signedIn = Date.now();
            const first = ["a", "b"].map(who => signaling().window(who).bearer);
            await Promise.all([join("a"), join("b")]);
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            const before = await Promise.all([transport("a"), transport("b")]);
            const sockets = ["a", "b"].map(who => signaling().window(who).sockets.length);
            const pairs = [["a", "b"], ["b", "a"]];
            let longest = 0, readings = 0, last = signaling().window("a").started = Date.now();
            const from = last;
            while (Date.now() - signedIn < (faults.nothing ? 30_000 : LONG)) {
                await sleep(8000);
                // The page keeps the last ten seconds.
                for (const [who, other] of pairs) {
                    const tracks = await browsers[who].run(`return window.voiceProbe.samples(${last - 500})`);
                    const heard = tracks.flatMap(samples => samples.filter(({ db, hz }) => db > -50 && Math.abs(hz - TONE[other]) <= 15)).map(({ at }) => at).sort((one, two) => one - two);
                    const gap = Math.max(Date.now() - (heard.at(-1) ?? 0), ...heard.map((at, index) => index ? at - heard[index - 1] : 0));
                    longest = Math.max(longest, gap);
                    readings += heard.length;
                    if (heard.length < 30 || gap > 1000) fail(`${who} lost ${other} after ${Math.round((Date.now() - from) / 1000)} s: longest gap ${gap} ms, ${heard.length} readings`);
                }
                last = Date.now();
            }
            const after = await Promise.all([transport("a"), transport("b")]);
            if (after.some(({ peers }, index) => peers !== before[index].peers)) fail("somebody had to join again");
            if (["a", "b"].some((who, index) => signaling().window(who).sockets.length !== sockets[index])) fail("the signaling had to start again");
            if (await live("a") !== 1 || await live("b") !== 1) fail("not exactly one microphone each at the end");
            const renewals = ["a", "b"].map(who => signaling().window(who).sockets.at(-1).readies - 1);
            Object.assign(shared, { signedIn, first });
            const minutes = ((Date.now() - from) / MINUTE).toFixed(1);
            const lost = after.map(({ lost: count, received }) => (100 * count / (count + received)).toFixed(2));
            return `${minutes} minutes without a new connection or socket, longest gap between two readings of a tone ${longest} ms in ${readings} readings, ` +
                `${renewals.join(" and ")} renewals of the lease, ${lost.join(" and ")} % of the packets lost`;
        },

        async a_renewed_session_keeps_the_call() {
            if (!shared.signedIn) fail("the check before this one measures it, and did not get that far");
            const age = Date.now() - shared.signedIn;
            if (age < SIGN_IN) fail(`the sign-ins are only ${Math.round(age / MINUTE)} minutes old, so the first bearer may still be good`);
            for (const [index, who] of ["a", "b"].entries()) {
                // Any request shows which bearer the main process has by now.
                await signaling().window(who).act("readState").catch(error => fail(`${who} is no longer signed in: ${error.message}`));
                const { bearer, bearers } = signaling().window(who);
                if (bearers.size < 2 || bearer === shared.first[index]) fail(`${who} still uses its first bearer`);
                if ((await state(who)).phase !== "connected") fail(`${who} is not in the call`);
            }
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            const { line, sockets } = signaling().window("a");
            const count = sockets.length;
            line.cut();
            await until("a resuming with the renewed sign-in", 6000, () => sockets.length > count && sockets.at(-1).resumed === true).catch(error => fail(error.message));
            await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
            // Last, because the host takes an old bearer for a theft and may end the sign-in.
            const late = signaling().knock("a", { bearer: shared.first[0] });
            const said = await late.answer;
            late.close();
            if (said !== 401) fail(`the first bearer still opens a socket: ${said}`);
            return `${Math.round(age / MINUTE)} minutes after the sign-in: both have a new bearer, the first one gets 401, and a lost socket resumed the same seat`;
        }
    };
}

export function longFaults({ faults, turn }) {
    const set = () => {
        faults.nothing = true;
        return () => { delete faults.nothing; };
    };
    return [
        ["a_long_call_stays_up", "the relay ends after ten seconds", kitFault, /(a lost b|b lost a) after \d+ s/],
        ["a_renewed_session_keeps_the_call", "the call is too short", set, /only 0 minutes old|did not get that far/]
    ];
    async function kitFault() {
        faults.nothing = true;
        const timer = setTimeout(() => void turn().kill(), 10_000);
        return async () => { clearTimeout(timer); delete faults.nothing; await turn().start(); };
    }
}
