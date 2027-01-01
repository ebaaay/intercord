// The harness itself. It runs on the TURN host inside the sandbox; run.sh starts it.
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { ACCEPTANCE, IMPLEMENTED, NOT_IMPLEMENTED } from "./checks.mjs";
import { accessChecks, accessFaults } from "./access.mjs";
import { Browser } from "./browser.mjs";
import { relayOnlyTo, startCoturn } from "./coturn.mjs";
import { MORE_PLACES, PLACES, TURN_ADDRESS, addCable, badLine, blockUdp, createHost, kill, spawnIn } from "./net.mjs";
import { RANGES, randomAddress, runningPolicyProblems } from "./policy.mjs";
import { TURN_USER } from "./host.mjs";
import { longChecks, longFaults } from "./long.mjs";
import { networkChecks, networkFaults } from "./network.mjs";
import { leaseChecks, leaseFaults } from "./lease.mjs";
import { roomChecks, roomFaults } from "./room.mjs";
import { deadline, readJson, sleep, until } from "./util.mjs";

const [mode, work] = process.argv.slice(2);
const programs = process.env.VOICE_IT_DIR;
const libraries = `${programs}/root/usr/lib/x86_64-linux-gnu`;
const here = name => fileURLToPath(new URL(name, import.meta.url));
const started = Date.now();
const say = text => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${text}`);
const report = line => {
    if (mode === "client") appendFileSync(process.env.VOICE_IT_LINES, JSON.stringify(line) + "\n");
    else if (mode !== "real-sfu") writeSync(3, JSON.stringify(line) + "\n");
};
const log = name => openSync(`${work}/${name}.log`, "a");

const AUDIBLE = -50;
const SILENT = -70;
// A tone counts only without a gap for this long, and only if any other sound is this many dB weaker.
const SUSTAINED = 1000;
const PURE = 20;
const REMOVAL_LIMIT = 1000;
// The sound has to have stopped at the SFU when the host answers, so only the way of the last packets is left. What is
// heard ends later, because the page stretches the last sound.
const PACKET_LIMIT = 250;
const PROBE_PORT = 40999;
const CHANNEL = "voice-it";
const TONE = { a: 440, b: 880 };
// A third client, for the checks that need somebody who stays.
if (mode === "client") {
    Object.assign(PLACES, MORE_PLACES);
    TONE.c = 1320;
}
// Broken things need no long wait. A proof also requires the reason, so impatience cannot pass for a catch.
const proving = mode === "prove" || process.env.VOICE_IT_PROVE === "1";
const PATIENCE = proving ? { tone: 4000, join: 5000 } : { tone: 6000, join: 10_000 };
const turnSecret = randomBytes(32).toString("hex");
const faults = {};

function fail(message) { throw new Error(message); }

// Chromium clicks when it starts the file again, so the tone outlasts the run.
const TONE_SECONDS = 300;
const TONE_RATE = 16_000;
function writeTone(file, hz) {
    const count = TONE_SECONDS * TONE_RATE;
    const data = Buffer.alloc(44 + count * 2);
    data.write("RIFF", 0);
    data.writeUInt32LE(36 + count * 2, 4);
    data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(TONE_RATE, 24);
    data.writeUInt32LE(TONE_RATE * 2, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write("data", 36);
    data.writeUInt32LE(count * 2, 40);
    for (let at = 0; at < count; at += 1) data.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * hz * at / TONE_RATE)), 44 + at * 2);
    writeFileSync(file, data);
}

function runNode(network, script, args) {
    const command = [here(script), ...args];
    const child = network ? spawnIn(network, process.execPath, command) : spawn(process.execPath, command);
    return deadline(script, 15_000, readJson(child, script));
}

// ---- what a client hears ----

const lastSamples = async (browser, count = 4) =>
    (await browser.run("return window.voiceProbe.samples(window.voiceProbe.now() - 1000)")).map(samples => samples.slice(-count));
const close = (hz, wanted) => Math.abs(hz - wanted) <= 15;

const isTone = (sample, wanted) => sample.db > AUDIBLE && close(sample.hz, wanted) && sample.below >= PURE;
const MAX_GAP = 200;

// True once the client has heard this tone and nothing else for the whole time, otherwise a description of what it hears.
async function hearsOnly(browser, wanted) {
    const { now, tracks } = await browser.run(
        `const now = window.voiceProbe.now(); return { now, tracks: window.voiceProbe.samples(now - ${SUSTAINED + 250}) }`);
    const sounding = tracks.filter(samples => samples.some(sample => sample.db > SILENT));
    if (sounding.length === 1) {
        const [samples] = sounding;
        const steady = samples.every((sample, index) => isTone(sample, wanted) && (samples[index + 1]?.at ?? now) - sample.at <= MAX_GAP);
        if (steady && samples.at(-1).at - samples[0].at >= SUSTAINED) return true;
    }
    return sounding.map(samples => samples.at(-1)).filter(sample => sample.db > SILENT)
        .map(({ hz, db, below }) => `${hz} Hz at ${db} dB${below < PURE ? ` with another sound ${below} dB below` : ""}`).join(" and ") || "silence";
}

// The same for several people at once: true once exactly these tones have sounded all the time, each on a track of its own.
async function hears(name, tones) {
    const { now, tracks } = await browsers[name].run(
        `const now = window.voiceProbe.now(); return { now, tracks: window.voiceProbe.samples(now - ${SUSTAINED + 250}) }`);
    const sounding = tracks.filter(samples => samples.some(sample => sample.db > SILENT));
    const heard = sounding.map(samples => tones.find(tone => samples.every((sample, index) =>
        isTone(sample, tone) && (samples[index + 1]?.at ?? now) - sample.at <= MAX_GAP) && samples.at(-1).at - samples[0].at >= SUSTAINED));
    if (sounding.length === tones.length && new Set(heard).size === tones.length && !heard.includes(undefined)) return true;
    return sounding.map(samples => samples.at(-1)).map(({ hz, db, below }) => `${hz} Hz at ${db} dB, ${below} dB above the rest`).join(" and ") || "silence";
}

// How long one track played this tone without a gap at most, and what ended it the last time.
function longestTone(tracks, wanted) {
    let longest = 0;
    let broken = "";
    for (const samples of tracks) {
        let start = null;
        for (const [index, sample] of samples.entries()) {
            const gap = index ? sample.at - samples[index - 1].at : 0;
            if (start !== null && gap > MAX_GAP) broken = `${gap} ms without a reading`;
            else if (start !== null && !isTone(sample, wanted)) broken = `${sample.hz} Hz at ${sample.db} dB, another sound ${sample.below} dB below`;
            if (!isTone(sample, wanted)) start = null;
            else if (start === null || gap > MAX_GAP) start = sample.at;
            if (start !== null) longest = Math.max(longest, sample.at - start);
        }
    }
    return `heard for at most ${longest} ms at a time${broken && `, last broken by ${broken}`}`;
}

// Resolves to the time until the tone began.
async function waitForTone(name, wanted, ms = PATIENCE.tone) {
    const start = Date.now();
    try {
        return Math.max(0, await until(`${name} hearing only ${wanted} Hz for ${SUSTAINED} ms`, ms, () => hearsOnly(browsers[name], wanted)) - SUSTAINED);
    } catch (error) {
        const tracks = await browsers[name].run(`return window.voiceProbe.samples(${start})`);
        throw new Error(`${error.message}, ${longestTone(tracks, wanted)}`, { cause: error });
    }
}
const waitForSilence = (name, ms = 4000) => until(`silence at ${name}`, ms, async () => {
    // A client that closed its connection hears nothing either.
    if ((await transport(name)).state === "none") return true;
    const tracks = await lastSamples(browsers[name]);
    if (tracks.length === 0 || tracks.some(samples => samples.length < 4)) return "no readings";
    return tracks.flat().every(sample => sample.db <= SILENT) || "still audible";
});
const transport = name => browsers[name].run("return window.voiceProbe.transport()");

// ---- seats ----

const browsers = {};
let sfu, signaling, turn;

const join = (name, { channel = CHANNEL, seat = "publish" } = {}) => deadline(`${name} joining`, PATIENCE.join,
    browsers[name].run(`await window.voiceClient.join(${JSON.stringify(channel)}, ${JSON.stringify(seat)})`));
const controls = {
    mute: (name, muted) => browsers[name].run(`await window.voiceClient.setMuted(${muted})`),
    deafen: (name, deafened) => browsers[name].run(`await window.voiceClient.setDeafened(${deafened})`),
    leave: name => browsers[name].run("await window.voiceClient.leave()")
};
const state = name => browsers[name].run("return window.voiceClient.state()");
const live = name => browsers[name].run("return window.voiceProbe.live()");
const bothTones = ms => Promise.all([waitForTone("a", TONE.b, ms), waitForTone("b", TONE.a, ms)]);
const inPhase = (name, phase, ms) => until(`${name} being ${phase}`, ms, async () => {
    const now = await state(name);
    return now.phase === phase || `${now.phase} ${now.ended ?? ""}`;
});
const joinBoth = () => Promise.all([join("a"), join("b")]);

// ---- checks ----

async function noPath(from, to) {
    const [direct, listener, relay] = await Promise.all([
        runNode(from.network, "reach.mjs", ["try", to.address, PROBE_PORT]),
        // From inside, because the deployed relay keeps even its own host away from the SFU. The relay check shows that
        // coturn gets through.
        runNode(to.network, "reach.mjs", ["try", to.address, PROBE_PORT]),
        new Promise(done => {
            const child = spawnIn(from.network, process.execPath, ["-e",
                `require("net").connect(3478,"${TURN_ADDRESS}").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`]);
            child.on("exit", code => done(code === 0));
        })
    ]);
    if (!listener.udp || !listener.tcp) fail(`the listener in network ${to.network} does not answer, so silence proves nothing`);
    if (!relay) fail(`client ${from.network} cannot reach coturn, so silence proves nothing`);
    const open = Object.keys(direct).filter(kind => direct[kind]);
    if (open.length) fail(`${from.network} reached ${to.network} directly over ${open.join(" and ")}`);
    return `${from.network} to ${to.network}`;
}

// The address after the SFU's, which nothing uses.
const unusedNeighbor = address => address.replace(/\d+$/, last => Number(last) + 1);

const checks = {
    async clients_cannot_reach_each_other_directly() {
        const paths = await Promise.all([noPath(PLACES.a, PLACES.b), noPath(PLACES.b, PLACES.a)]);
        return `UDP and TCP blocked: ${paths.join(", ")}. The same listeners answer in their own network`;
    },

    async clients_cannot_reach_the_sfu_directly() {
        const paths = await Promise.all([noPath(PLACES.a, turn.sfu), noPath(PLACES.b, turn.sfu)]);
        return `UDP and TCP blocked: ${paths.join(", ")}. The same listener answers in its own network`;
    },

    async relay_to_another_peer_is_refused() {
        const known = [
            ...Object.values(PLACES).flatMap(place => [place.address, place.host]), TURN_ADDRESS, turn.sfu.host, "127.0.0.1",
            unusedNeighbor(turn.sfu.address), "192.168.1.1", "172.16.0.1", "1.1.1.1", "169.254.169.254"
        ];
        // The settings are what rules out every address. The requests show that coturn acts on them.
        const problems = runningPolicyProblems(turn.sfu.address);
        const drawn = await Promise.all(Object.values(PLACES).map(async ({ network }) => {
            const random = Object.keys(RANGES).flatMap(range => [randomAddress(range), randomAddress(range)])
                .filter(address => address !== turn.sfu.address);
            const refused = [...new Set([...known, ...random])];
            const username = `${Math.floor(Date.now() / 1000) + 60}:probe-${network}`;
            const password = createHmac("sha1", turnSecret).update(username).digest("base64");
            const answers = await runNode(network, "turn-probe.mjs", [TURN_ADDRESS, username, password, PROBE_PORT, turn.sfu.address, ...refused]);
            const allowed = answers[turn.sfu.address];
            if (allowed.permission !== 0 || allowed.channel !== 0 || !allowed.echoed) fail(`relay to the SFU does not work: ${JSON.stringify(allowed)}`);
            const open = refused.filter(peer => answers[peer].permission !== 403 || answers[peer].channel !== 403 || answers[peer].echoed);
            if (open.length) problems.push(`coturn did not refuse client ${network} a relay to ${open.join(", ")}: ${JSON.stringify(answers[open[0]])}`);
            return `${network} ${random.join(" ")}`;
        }));
        if (problems.length) fail(problems.join("; "));
        return `the running coturn denies every address and allows only ${turn.sfu.address}. 403 for ${known.length} fixed addresses and for random ones: ${drawn.join(", ")}`;
    },

    async offers_contain_only_relay_candidates() {
        const counts = [];
        for (const name of ["a", "b"]) {
            const { candidates, sdp } = await browsers[name].run("return window.voiceProbe.offered()");
            // What the browser gathered, what its offer holds now, and what really left the page, in the offer or after it.
            const places = { gathered: candidates.join("\n"), "the offer": sdp, "the signaling": browsers[name].frames.join("\n") };
            for (const [where, text] of Object.entries(places)) {
                const types = [...text.matchAll(/ typ (\w+)/g)].map(match => match[1]);
                if (types.length === 0) fail(`${name}: no candidates in ${where}`);
                const other = types.filter(type => type !== "relay");
                if (other.length) fail(`${name}: ${where} contains ${[...new Set(other)].join(", ")} candidates`);
                if (where === "the signaling") counts.push(`${name} ${types.length}`);
            }
        }
        return `relay candidates sent: ${counts.join(", ")}`;
    },

    a_hears_b_over_turn_udp: () => hearsOver("a", TONE.b, "udp"),
    // Both clients get the same addresses, UDP first. The network of b drops UDP, see joinWithoutUdp.
    async b_falls_back_to_turn_tcp_when_udp_is_blocked() {
        const { servers } = await browsers.b.run("return window.voiceProbe.offered()");
        if (!servers.some(url => /^turn:(?!.*transport=tcp)/.test(url))) fail(`b was offered no UDP address to fall back from: ${servers.join(", ")}`);
        return hearsOver("b", TONE.a, "tcp");
    },

    async mute_silences_and_unmute_restores() {
        await waitForTone("b", TONE.a).catch(error => fail(`no level to mute: ${error.message}`));
        const before = (await lastSamples(browsers.b)).flat().filter(sample => sample.db > AUDIBLE);
        const calls = await Promise.all([transport("a"), transport("b")]);
        await controls.mute("a", true);
        const muted = await waitForSilence("b").catch(error => fail(`mute did not silence a: ${error.message}`));
        const from = Date.now();
        // Long enough that everything a heard in the last second came after the mute.
        await sleep(SUSTAINED + 300);
        await waitForTone("a", TONE.b).catch(error => fail(`a stopped hearing b while muted: ${error.message}`));
        const quiet = (await browsers.b.run(`return window.voiceProbe.samples(${from})`));
        if (quiet.some(samples => samples.length < 12 || samples.at(-1).clock - samples[0].clock < 0.5)) fail("the analyser stopped while a was muted");
        const peak = Math.max(...quiet.flat().map(sample => sample.db));
        if (peak > SILENT) fail(`a was audible while muted, at ${peak} dB`);
        await controls.mute("a", false);
        const back = await waitForTone("b", TONE.a, 5000).catch(error => fail(`unmute did not restore a: ${error.message}`));
        const after = (await lastSamples(browsers.b)).flat().filter(sample => sample.db > AUDIBLE);
        if (Math.abs(after.at(-1).db - before.at(-1).db) > 3) fail(`the level came back at ${after.at(-1).db} dB instead of ${before.at(-1).db} dB`);
        // A call that drops and comes back at once is also silent for a moment.
        for (const call of calls) {
            const name = call === calls[0] ? "a" : "b";
            if ((await transport(name)).peers !== call.peers) fail(`${name} lost its call and joined again during the mute`);
        }
        return `level at b: ${before.at(-1).db} dB, muted ${peak} dB after ${muted} ms, unmuted ${after.at(-1).db} dB after ${back} ms`;
    },

    async removal_stops_media_at_the_sfu_and_only_for_that_seat() {
        await Promise.all([waitForTone("a", TONE.b), waitForTone("b", TONE.a)]);
        const [before, bystander] = await Promise.all([transport("a"), transport("b")]);
        // From here a is told nothing, so only the SFU can end the call. A modified client would behave the same.
        browsers.a.hold();
        await deadline("the removal", 5000, signaling.remove("a"));
        const acknowledged = Date.now();
        await sleep(3000);
        const now = Date.now();
        const [a, b, atA, atB] = await Promise.all([transport("a"), transport("b"),
            browsers.a.run("return window.voiceProbe.samples(0)"), browsers.b.run("return window.voiceProbe.samples(0)")]);
        if (a.sent - before.sent < 25) fail("a stopped sending by itself, so this shows nothing about the SFU");
        if (b.peers !== bystander.peers) fail("b had to join again after the removal of a");
        if (b.state === "none") fail("the call of b did not survive the removal of a: b closed its connection");
        const delays = { a: a.lastPacketAt - acknowledged, b: b.lastPacketAt - acknowledged };
        for (const [name, delay] of Object.entries(delays)) {
            // The clock check: a wrong timestamp base must not look like an early stop.
            if (Math.abs(delay) > now - acknowledged + 2000) fail(`the last packet time at ${name} is not usable: ${delay} ms`);
            if (delay > REMOVAL_LIMIT) fail(`${name} still received media ${Math.round(delay)} ms after the acknowledgement`);
        }
        const lastHeard = tracks => Math.max(...tracks.flat().filter(sample => sample.db > SILENT).map(sample => sample.at)) - acknowledged;
        const heard = Math.max(lastHeard(atA), lastHeard(atB));
        if (heard > REMOVAL_LIMIT) fail(`audio was still heard ${heard} ms after the acknowledgement`);
        // The other seat must have survived, so a comes back alone.
        await join("a").catch(error => fail(`a could not rejoin: ${error.message.split("\n")[0]}`));
        const [back] = await Promise.all([waitForTone("a", TONE.b), waitForTone("b", TONE.a)])
            .catch(error => fail(`the call of b did not survive the removal of a: ${error.message}`));
        if ((await transport("b")).peers !== bystander.peers) fail("b had to join again after the removal of a");
        return `last packet at b ${Math.round(delays.b)} ms and at a ${Math.round(delays.a)} ms after the acknowledgement, last sound ${heard} ms. a kept sending. b stayed, and both tones were back ${back} ms after a rejoined`;
    },

    media_returns_after_an_sfu_restart: () => survives("the SFU", sfu),
    media_returns_after_a_coturn_restart: () => survives("coturn", turn),
    media_returns_after_a_gateway_restart: () => survives("the gateway", signaling),

    async a_dropped_socket_keeps_the_call() {
        await joinBoth();
        await bothTones();
        const before = await Promise.all([transport("a"), transport("b")]);
        const members = ({ participants }) => participants.map(({ member }) => member).sort();
        const original = members(await state("a"));
        if (original.length !== 2) fail("the call began without both members in the roster");
        const stale = `m_${randomBytes(32).toString("base64url")}`;
        signaling.seedResumeState("a", stale);
        await until("the stale room and speaking state", 3000, async () => {
            const beforeResume = await state("a");
            return members(beforeResume).includes(stale) && beforeResume.speaking.includes(stale);
        });
        const from = Date.now();
        await cut("a");
        await sleep(3000);
        for (const [name, tone] of [["a", TONE.b], ["b", TONE.a]]) {
            const tracks = await browsers[name].run(`return window.voiceProbe.samples(${from})`);
            const best = Math.max(...tracks.map(samples => samples.findIndex(sample => !isTone(sample, tone)) === -1 && samples.length
                ? samples.at(-1).at - samples[0].at : 0));
            if (best < 2500) fail(`the tone at ${name} did not go on: ${longestTone(tracks, tone)}`);
        }
        await inPhase("a", "connected", 3000);
        const after = await Promise.all([transport("a"), transport("b")]);
        if (after.some((call, index) => call.peers !== before[index].peers)) fail("a client built a new connection");
        const [first] = browsers.a.frames.map(frame => JSON.parse(frame));
        if (first.type !== "join" || !first.resume) fail("a never opened a second socket to resume");
        const refreshed = await state("a");
        if (JSON.stringify(members(refreshed)) !== JSON.stringify(original)) fail("the resume participants snapshot did not replace the stale roster");
        if (refreshed.speaking.includes(stale)) fail("the resume speaking snapshot did not clear the stale speaker");
        return "both tones without a gap for 3 s, same connections, whole room known again";
    },

    async deafen_stops_playback_and_sending() {
        await joinBoth();
        await bothTones();
        const audible = () => browsers.a.run("return window.voiceProbe.audible()");
        if (await audible() !== 1) fail(`a plays ${await audible()} voices, not 1`);
        await controls.deafen("a", true);
        await waitForSilence("b").catch(error => fail(`deafen did not stop a from sending: ${error.message}`));
        if (await audible() !== 0) fail("a still plays a voice while deafened");
        await controls.deafen("a", false);
        await bothTones(5000).catch(error => fail(`undeafen did not restore the call: ${error.message}`));
        if (await audible() !== 1) fail("a plays nobody after undeafening");
        return "silent both ways while deafened, both tones back";
    },

    async undeafen_keeps_an_earlier_mute() {
        await joinBoth();
        await bothTones();
        await controls.mute("a", true);
        await controls.deafen("a", true);
        await controls.deafen("a", false);
        await sleep(1000);
        await waitForSilence("b").catch(error => fail(`undeafening also unmuted a: ${error.message}`));
        await waitForTone("a", TONE.b);
        await controls.mute("a", false);
        await waitForTone("b", TONE.a);
        return "still muted after deafen and undeafen";
    },

    async joining_muted_sends_nothing() {
        await controls.leave("a");
        await controls.mute("a", true);
        await joinBoth();
        await waitForTone("a", TONE.b);
        const from = Date.now();
        await sleep(1500);
        const peak = Math.max(...(await browsers.b.run(`return window.voiceProbe.samples(${from})`)).flat().map(sample => sample.db));
        const shown = (await state("b")).participants.filter(entry => entry.muted).length;
        await controls.mute("a", false);
        if (peak > SILENT) fail(`a joined muted and was heard at ${peak} dB`);
        if (shown !== 1) fail("b does not see that a is muted");
        await waitForTone("b", TONE.a);
        return `b heard at most ${peak} dB and saw a as muted`;
    },

    async packet_loss_and_jitter_leave_the_call_audible() {
        await joinBoth();
        await bothTones();
        const results = [];
        for (const [loss, least] of [[2, 0.95], [5, 0.9], [10, 0.8]]) {
            const repair = [PLACES.a, PLACES.b].map(place => badLine(place, { loss: faults.loss ?? loss }));
            try {
                await sleep(1500);
                // At 2 % about six of 300 packets are lost, and once in sixty times too few to show anything. Only then
                // it listens again, and every time the tone has to stay.
                for (let tries = 4, share = 0; share < loss * 0.3; tries -= 1) {
                    if (!tries) fail(`only ${share.toFixed(1)} % of the packets to a were lost at ${loss} %, so this shows nothing`);
                    const from = Date.now();
                    const before = await transport("a");
                    await sleep(6000);
                    // Client a uses UDP, so its receiver counts what is missing. TCP repeats lost packets for b.
                    const [lost, received] = await transport("a").then(now => [now.lost - before.lost, now.received - before.received]);
                    share = 100 * lost / Math.max(1, lost + received);
                    const heard = {};
                    for (const [name, tone] of [["a", TONE.b], ["b", TONE.a]]) {
                        const tracks = await browsers[name].run(`return window.voiceProbe.samples(${from})`);
                        heard[name] = Math.max(0, ...tracks.map(samples => samples.length < 60 ? 0
                            : samples.filter(sample => sample.db > AUDIBLE && close(sample.hz, tone)).length / samples.length));
                    }
                    results.push(`${loss} % (a missed ${share.toFixed(1)} %): a ${Math.round(heard.a * 100)} %, b ${Math.round(heard.b * 100)} %`);
                    if (Math.min(heard.a, heard.b) < least) fail(`too little of the tone is left at ${results.at(-1)}, at least ${least * 100} % wanted`);
                }
            } finally {
                for (const undo of repair) undo();
            }
        }
        await bothTones();
        return `share of the time with the right tone, 100 ms delay and 10 ms jitter: ${results.join("; ")}`;
    },

    client_reconnects_by_itself_after_an_sfu_restart: () => recovers("the SFU", sfu),
    client_reconnects_by_itself_after_a_coturn_restart: () => recovers("coturn", turn),
    client_reconnects_by_itself_after_a_gateway_restart: () => recovers("the gateway", signaling),

    async client_stays_out_after_leaving() {
        await joinBoth();
        await bothTones();
        await controls.leave("a");
        await waitForSilence("b");
        const before = await browsers.a.run("return { peers: window.voiceProbe.peers.length, captures: window.voiceProbe.captures() }");
        await stay();
        const after = await browsers.a.run("return { peers: window.voiceProbe.peers.length, captures: window.voiceProbe.captures() }");
        if (JSON.stringify(before) !== JSON.stringify(after) || (await state("a")).phase !== "idle") fail("a came back by itself after leaving");
        return "no connection and no microphone for 6 s after leaving";
    },

    async every_end_stops_the_microphone() {
        const ends = { leaving: () => controls.leave("a"), "a kick": () => signaling.remove("a"), "a dead gateway": () => signaling.kill() };
        for (const [what, end] of Object.entries(ends)) {
            await join("a");
            if (await live("a") !== 1) fail(`a has ${await live("a")} open microphones in a call, not 1`);
            await end();
            // A dead gateway first counts as a lost socket, and the microphone stays open for up to 10 seconds.
            await until(`the microphone closing after ${what}`, what === "a dead gateway" ? 12_000 : 500, async () => await live("a") === 0 || "still open")
                .catch(error => fail(error.message));
            // It must also stay closed while the client tries again. After a kick the first try comes after half a second,
            // and this gateway admits it. The other two ends never let a back in.
            const captures = await browsers.a.run("return window.voiceProbe.captures()");
            const watched = what === "a kick" ? 400 : 4000;
            for (const until = Date.now() + watched; Date.now() < until; await sleep(50)) {
                if (await live("a") !== 0) fail(`the microphone opened again after ${what}`);
            }
            if (what !== "a kick" && await browsers.a.run("return window.voiceProbe.captures()") !== captures) fail(`the microphone opened for a moment after ${what}`);
            await controls.leave("a");
        }
        await signaling.start();
        return `closed after ${Object.keys(ends).join(", ")}, and closed while trying to reach a dead gateway`;
    }
};
let cut = async name => browsers[name].cut();
let stay = () => sleep(6000);

// Unlike survives(), nobody calls join again.
async function recovers(what, service) {
    await joinBoth();
    await bothTones();
    await service.kill();
    await Promise.all([waitForSilence("a"), waitForSilence("b")]).catch(error => fail(`killing ${what} did not stop the audio: ${error.message}`));
    if (!faults.keepDown) await service.start();
    const from = Date.now();
    await bothTones(faults.keepDown ? 8000 : 40_000).catch(error => fail(`no recovery after a restart of ${what}: ${error.message}`));
    const microphones = await Promise.all([live("a"), live("b")]);
    if (microphones.some(count => count !== 1)) fail(`${microphones.join(" and ")} microphones are open after the recovery`);
    return `both tones back ${Date.now() - from} ms after the restart, without joining again`;
}

// Block UDP for b, and only for media: the checks before the first call need it to show what UDP cannot reach.
let allowUdp = null;
async function joinWithoutUdp({ delayUdpForA = false } = {}) {
    allowUdp ??= blockUdp(PLACES.b);
    if (!delayUdpForA) return joinBoth();

    // Make the TCP allocation win the gathering race, then allow UDP to retry.
    const restore = blockUdp(PLACES.a);
    await Promise.all([joinBoth(), until("a gathering a TCP relay", 3000, async () => {
        const { candidates } = await browsers.a.run("return window.voiceProbe.offered()");
        return candidates.some(candidate => candidate.includes(" typ relay"));
    }, 10).finally(restore)]);
}

async function hearsOver(name, tone, protocol) {
    const wait = await waitForTone(name, tone);
    // A browser may start on the first path that works and move to the preferred one.
    await until("the expected path", 2000, async () => (await transport(name)).protocol === protocol).catch(() => {});
    const { type, protocol: used } = await transport(name);
    if (type !== "relay" || used !== protocol) {
        const { candidates } = await browsers[name].run("return window.voiceProbe.offered()");
        fail(`${name} is connected through ${type} over ${used}, not relay over ${protocol}. Its relays: ${candidates.map(text => text.split(" ").slice(3, 6).join(" ")).join(", ")}`);
    }
    const { hz, db, below } = (await lastSamples(browsers[name])).flat().findLast(sample => sample.db > AUDIBLE);
    return `heard ${hz} Hz (${tone} sent) at ${db} dB for ${SUSTAINED} ms, any other sound ${below} dB below, relay over ${used}, ${wait} ms after the check began`;
}

async function survives(what, service) {
    await joinBoth();
    await Promise.all([waitForTone("a", TONE.b), waitForTone("b", TONE.a)]);
    const [oldPid, before] = [service.pid, await transport("a")];
    const died = Date.now();
    await service.kill();
    await Promise.all([waitForSilence("a"), waitForSilence("b")]).catch(error => fail(`killing ${what} did not stop the audio: ${error.message}`));
    const silent = Date.now() - died;
    if (!faults.keepDown) await service.start();
    if (!faults.keepDown && (!service.pid || service.pid === oldPid)) fail(`${what} was not restarted`);
    const rejoined = Date.now();
    await joinBoth().catch(error => fail(`could not rejoin: ${error.message.split("\n")[0]}`));
    const listening = Date.now();
    const waits = await Promise.all([waitForTone("a", TONE.b), waitForTone("b", TONE.a)]);
    const heard = listening + Math.max(...waits);
    if ((await transport("a")).peers <= before.peers) fail("the old connection was reused");
    return `silent ${silent} ms after the kill, both tones back ${heard - rejoined} ms after rejoining`;
}

// ---- proofs: break one thing, and the check must fail for that reason ----

// What a client sends instead of its tone: a list of { hz, gain }, or null for the normal tone.
const mic = (name, microphone) => browsers[name].run(`window.voiceProbe.microphone = ${JSON.stringify(microphone)}`);
const policy = value => browsers.a.run(`window.voiceProbe.policy = ${JSON.stringify(value)}`);
const replaceMute = body => browsers.a.run(`window.realMute = window.voiceClient.setMuted; window.voiceClient.setMuted = ${body}`);
const replaceControl = async (control, body) => {
    await browsers.a.run(`window.realControl = window.voiceClient.${control}; window.voiceClient.${control} = ${body}`);
    return () => browsers.a.run(`window.voiceClient.${control} = window.realControl; void window.realControl(false)`);
};
// The client remembers its mute for the next call, so the repair must also unmute.
const restoreMute = () => browsers.a.run("window.voiceClient.setMuted = window.realMute; await window.voiceClient.setMuted(false)");
const replaceRemoval = remove => {
    const real = signaling.remove;
    const removeSeat = name => real.call(signaling, name);
    signaling.remove = name => remove(() => removeSeat(name), removeSeat);
    return () => { signaling.remove = real; };
};

// Replace the relay by one that also allows other peers, whichever TURN part is in use.
async function misconfigureRelay(peers) {
    await turn.kill();
    const open = await startCoturn({
        program: `${programs}/turnserver`, listen: TURN_ADDRESS, relay: turn.sfu.host, ports: turn.ports,
        secret: turnSecret, work, output: log("coturn"), peers, user: parts.turn.stub ? undefined : TURN_USER
    });
    return async () => { await kill(open); await turn.start(); };
}
async function nameOnly(transport) {
    turnUrls.splice(0, turnUrls.length, ...turn.urls.filter(url => url.endsWith(transport)));
    await join("b").catch(() => {});
    return () => { turnUrls.splice(0, turnUrls.length, ...turn.urls); };
}
const staysDown = service => () => {
    faults.keepDown = true;
    return async () => { faults.keepDown = false; await service.start(); };
};

const TONE_A = "a_hears_b_over_turn_udp";
const RELAY = "relay_to_another_peer_is_refused";
const MUTE = "mute_silences_and_unmute_restores";
const REMOVAL = "removal_stops_media_at_the_sfu_and_only_for_that_seat";
const FALLBACK = "b_falls_back_to_turn_tcp_when_udp_is_blocked";
const proofs = () => [
    ["clients_cannot_reach_each_other_directly", "a cable between the two client networks",
        () => addCable(PLACES.a, PLACES.b), /reached . directly over udp and tcp/],
    ["clients_cannot_reach_the_sfu_directly", "a cable from client b to the SFU",
        () => addCable(PLACES.b, turn.sfu), /b reached \S+ directly over udp and tcp/],
    [RELAY, "coturn also allows the clients", () => misconfigureRelay(relayOnlyTo(turn.sfu.address, PLACES.a.address, PLACES.b.address)),
        /^the configuration allows .*did not refuse client . a relay to 10\.77\.1\.2, 10\.77\.2\.2:/],
    [RELAY, "coturn also allows one whole range, 100.64.0.0/10", () => misconfigureRelay(relayOnlyTo(turn.sfu.address, "100.64.0.0-100.127.255.255")),
        /^the configuration allows .*did not refuse client . a relay to 100\.\d+\.\d+\.\d+, 100\.\d+\.\d+\.\d+:/],
    [RELAY, "coturn denies only the clients and itself, and relays to the rest of the world", () => misconfigureRelay([
        `--denied-peer-ip=10.77.0.0-10.77.2.255`, `--denied-peer-ip=${turn.sfu.host}`
        // coturn 4.19.2 always refuses 169.254.0.0/16, so no setting can open that one.
    ]), new RegExp(`^the configuration does not deny every address.* a relay to .*${unusedNeighbor(turn.sfu.address)}, 192.168.1.1, 172.16.0.1, 1.1.1.1, `)],
    ["offers_contain_only_relay_candidates", "a client that ignores the relay-only setting", async () => {
        await policy("all");
        await joinBoth();
        return () => policy(null);
    }, /contains host/],
    [TONE_A, "UDP is blocked for a as well as b", async () => {
        const restore = blockUdp(PLACES.a);
        await joinBoth();
        return restore;
    }, /a is connected through relay over tcp, not relay over udp/],
    [TONE_A, "b sends 660 Hz", async () => {
        await mic("b", [{ hz: 660, gain: 0.3 }]);
        await joinBoth();
        return () => mic("b", null);
    }, /last: 6[56]\d Hz/],
    [TONE_A, "b's tone plays for 0.7 s and then stops", async () => {
        await mic("b", [{ hz: TONE.b, gain: 0 }]);
        await joinBoth();
        await browsers.b.run(`const [{ gain }] = window.voiceProbe.tones;
            setTimeout(() => { gain.value = 0.3; }, 200);
            setTimeout(() => { gain.value = 0; }, 900);`);
        return () => mic("b", null);
    }, /last: silence\), heard for at most [4-9]\d\d ms/],
    [TONE_A, "another tone replaces b's for 0.2 s in every 0.9 s", async () => {
        await mic("b", [{ hz: TONE.b, gain: 0.3 }]);
        await joinBoth();
        // The first one at once. Otherwise the check can begin with 0.9 s of clean tone and the delay of the path.
        await browsers.b.run(`const [{ hz }] = window.voiceProbe.tones;
            const interrupt = () => {
                hz.value = 660;
                setTimeout(() => { hz.value = ${TONE.b}; }, 200);
            };
            interrupt();
            window.interruption = setInterval(interrupt, 900);`);
        return async () => { await browsers.b.run("clearInterval(window.interruption)"); await mic("b", null); };
    }, /heard for at most [4-9]\d\d ms/],
    [TONE_A, "a's own tone is mixed quietly into b's", async () => {
        await mic("b", [{ hz: TONE.b, gain: 0.3 }, { hz: TONE.a, gain: 0.1 }]);
        await joinBoth();
        return () => mic("b", null);
    }, /last: 88\d Hz at \S+ dB with another sound (9|10) dB below/],
    [FALLBACK, "UDP is not blocked, so there is nothing to fall back from", async () => {
        allowUdp();
        allowUdp = null;
        await joinBoth();
        return () => { allowUdp = blockUdp(PLACES.b); };
    }, /relay over udp, not relay over tcp/],
    [FALLBACK, "the gateway names only the UDP address", () => nameOnly("udp"), /last: silence/],
    [FALLBACK, "the gateway names only the TCP address", () => nameOnly("tcp"), /no UDP address to fall back from/],
    [FALLBACK, "a sends silence, although packets still flow", async () => {
        await mic("a", [{ hz: 440, gain: 0 }]);
        await joinBoth();
        return () => mic("a", null);
    }, /last: silence/],
    [MUTE, "the mute button does nothing", async () => {
        await joinBoth();
        await replaceMute("async () => {}");
        return restoreMute;
    }, /mute did not silence a/],
    [MUTE, "unmute does nothing", async () => {
        await joinBoth();
        await replaceMute("async muted => { if (muted) await window.realMute(true); }");
        return restoreMute;
    }, /unmute did not restore a/],
    [MUTE, "a is silent before muting (the audit's false pass)", async () => {
        await mic("a", [{ hz: 440, gain: 0 }]);
        await joinBoth();
        return () => mic("a", null);
    }, /no level to mute/],
    [MUTE, "muting also throws b out, which joins again at once", async () => {
        await joinBoth();
        const { mute } = controls;
        controls.mute = async (name, muted) => {
            await mute(name, muted);
            if (!muted) return;
            await signaling.remove("b");
            await join("b");
        };
        return () => { controls.mute = mute; };
    }, /b lost its call and joined again during the mute/],
    [REMOVAL, "the removal is acknowledged but not done", async () => {
        await joinBoth();
        return replaceRemoval(async () => {});
    }, /still received media/],
    [REMOVAL, "the seat goes 1.5 s after the acknowledgement", async () => {
        await joinBoth();
        return replaceRemoval(async real => { setTimeout(() => void real().catch(() => {}), 1500); });
    }, /still received media 1[4-9]\d\d ms/],
    [REMOVAL, "removing a also throws b out", async () => {
        await joinBoth();
        return replaceRemoval(async (real, remove) => { await real(); await remove("b"); });
    }, /the call of b did not survive|b had to join again/],
    [REMOVAL, "removing a restarts the whole SFU", async () => {
        await joinBoth();
        return replaceRemoval(async () => { await sfu.kill(); await sfu.start(); });
    }, /the call of b did not survive|b had to join again/],
    [REMOVAL, "b joins again to get its call back", async () => {
        await joinBoth();
        return replaceRemoval(async (real, remove) => {
            await real();
            await remove("b");
            await join("b");
        });
    }, /b had to join again/],
    ["a_dropped_socket_keeps_the_call", "the gateway drops the seat together with the socket", async () => {
        const real = cut;
        cut = async name => { await real(name); await signaling.remove(name); };
        return () => { cut = real; };
    }, /the tone at . did not go on/],
    ["deafen_stops_playback_and_sending", "the deafen button does nothing", () => replaceControl("setDeafened", "async () => {}"),
        /deafen did not stop a/],
    ["undeafen_keeps_an_earlier_mute", "undeafening also unmutes", () => replaceControl("setDeafened",
        "async deafened => { await window.realControl(deafened); if (!deafened) await window.voiceClient.setMuted(false); }"), /also unmuted a/],
    ["joining_muted_sends_nothing", "a mute before joining is forgotten", () => replaceControl("setMuted", "async () => {}"),
        /joined muted and was heard/],
    ["packet_loss_and_jitter_leave_the_call_audible", "70 % of all packets are lost", () => {
        faults.loss = 70;
        return () => { delete faults.loss; };
    }, /too little of the tone is left/],
    ["client_reconnects_by_itself_after_an_sfu_restart", "the SFU stays down", staysDown(sfu), /no recovery/],
    ["client_reconnects_by_itself_after_a_coturn_restart", "coturn stays down", staysDown(turn), /no recovery/],
    ["client_reconnects_by_itself_after_a_gateway_restart", "the gateway stays down", staysDown(signaling), /no recovery/],
    ["client_stays_out_after_leaving", "a joins again after leaving", () => {
        const real = stay;
        stay = () => join("a");
        return () => { stay = real; };
    }, /came back by itself/],
    ["every_end_stops_the_microphone", "stopping a track does nothing", async () => {
        await browsers.a.run("window.realStop = MediaStreamTrack.prototype.stop; MediaStreamTrack.prototype.stop = () => {}");
        return () => browsers.a.run(`MediaStreamTrack.prototype.stop = window.realStop;
            for (const { connection } of window.voiceProbe.peers) for (const { track } of connection.getSenders()) track?.stop();`);
    }, /has 2 open microphones in a call, not 1|microphone closing after leaving/],
    ["every_end_stops_the_microphone", "the page opens the microphone again two seconds after leaving", async () => {
        await browsers.a.run(`window.realLeave = window.voiceClient.leave; window.voiceClient.leave = async () => {
            await window.realLeave();
            window.reopen = setTimeout(async () => { window.reopened = await navigator.mediaDevices.getUserMedia({ audio: true }); }, 2000);
        }`);
        return () => browsers.a.run(`window.voiceClient.leave = window.realLeave; clearTimeout(window.reopen);
            window.reopened?.getTracks().forEach(track => track.stop())`);
    }, /microphone opened again after leaving/],
    ["media_returns_after_an_sfu_restart", "the SFU stays down", staysDown(sfu), /could not rejoin/],
    ["media_returns_after_a_coturn_restart", "coturn stays down", staysDown(turn), /could not rejoin/],
    ["media_returns_after_a_gateway_restart", "the gateway stays down", staysDown(signaling), /could not rejoin/]
];

// For the runs with real parts. What is the same as with stubs comes from the list above.
const SHARED = ["packet_loss", "clients_cannot_reach", RELAY, "offers_contain", TONE_A, MUTE, "deafen_stops", "undeafen_keeps", "joining_muted", "client_stays_out"];
const realProofs = () => [
    ...accessFaults(kit), ...roomFaults(kit), ...leaseFaults(kit), ...networkFaults(kit), ...longFaults(kit),
    // Without the check in the main process a modified page could offer its own addresses. That one is further down.
    ...proofs().filter(([name, broken]) => SHARED.some(start => name.startsWith(start)) && !/relay-only setting|joins again at once|whole range/.test(broken)),
    ["offers_contain_only_relay_candidates", "the page also shows an address of its own", async () => {
        await joinBoth();
        browsers.a.frames.push("candidate:1 1 udp 1 10.77.1.2 9 typ host");
        return () => browsers.a.frames.pop();
    }, /the signaling contains host candidates/],
    [FALLBACK, "UDP is not blocked, so there is nothing to fall back from", async () => {
        allowUdp();
        allowUdp = null;
        await joinBoth();
        return () => { allowUdp = blockUdp(PLACES.b); };
    }, /relay over udp, not relay over tcp/],
    ["a_lost_connection_resumes_the_same_call", "the line stays down", () => {
        const { line } = signaling.window("a");
        line.down = true;
        return () => { line.down = false; };
    }, /a joining|the call ended|a second socket with the same seat did not happen/],
    ["a_kick_ends_the_call_and_closes_the_microphone", "the kick is acknowledged but not done", () => replaceRemoval(async () => ({ state: "done" })),
        /the microphone of a closing did not happen/],
    ["a_kick_says_so_while_the_sfu_does_not_answer", "the answer hides that the call is still open", () => {
        const restore = replaceRemoval(async real => ({ ...await real(), voice: undefined }));
        return async () => { restore(); await signaling.createWindow("a"); };
    }, /the moderator did not hear that the call was still open/],
    ["the_screens_join_show_the_room_and_leave", "the plugin does not see a call in Discord", async () => {
        await browsers.a.run("window.realCall = window.voiceScreens.discordCall; window.voiceScreens.discordCall = () => {}");
        return () => browsers.a.run("window.voiceScreens.discordCall = window.realCall");
    }, /a joined beside a call in Discord/],
    ["a_call_goes_on_while_another_view_is_open", "closing the view also signs out", () => {
        const window = signaling.window("a"), real = window.act;
        window.act = (action, ...values) => real(action === "hide" ? "signOut" : action, ...values);
        return async () => { window.act = real; await browsers.a.run("window.voiceScreens.show(true)"); await signaling.createWindow("a"); };
    }, /hearing only \d+ Hz for 1000 ms did not happen/],
    ["every_way_out_closes_the_microphone_and_the_seat", "stopping a track does nothing", async () => {
        await browsers.a.run("window.realStop = MediaStreamTrack.prototype.stop; MediaStreamTrack.prototype.stop = () => {}");
        return () => browsers.a.run(`MediaStreamTrack.prototype.stop = window.realStop;
            for (const { connection } of window.voiceProbe.peers) for (const { track } of connection.getSenders()) track?.stop();`);
    }, /not exactly one open microphone|the microphone closing after leaving the call did not happen/],
    ["an_own_address_never_leaves_the_client", "the main process checks nothing", () => signaling.window("a").changeClient(), /was not stopped: it joined/],
    ["the_page_never_got_a_bearer", "the main process answers with the bearer", async () => {
        const window = signaling.window("a"), { voiceStart } = window.native;
        window.native.voiceStart = (...values) => { voiceStart(...values); return window.bearer; };
        await join("a");
        return () => { window.native.voiceStart = voiceStart; window.leaked = 0; };
    }, /a bearer went to the page/],
    ["a_client_that_hears_nothing_of_its_kick_is_silent_too", "the kick is acknowledged but not done", () => replaceRemoval(async () => {}), /still got audio/]
];

// Returns the number of breaks that were not caught, and the checks without one.
async function breakEach(names, all, faultList) {
    const unproven = new Set(names);
    let bad = 0;
    for (const [name, broken, apply, reason] of faultList) {
        // The network checks come first and need UDP everywhere. The first call blocks it for b.
        if (!allowUdp && !/directly|refused/.test(name)) allowUdp = blockUdp(PLACES.b);
        let outcome;
        // An earlier check may have left the page without answers.
        for (const browser of Object.values(browsers)) browser.release();
        try {
            const restore = await apply();
            try { outcome = `PASSED: ${await all[name]()}`; } catch (error) { outcome = error.message.split("\n")[0]; }
            await restore();
            // The real gateway tries again only after a while. Until then it lets nobody join.
            await sfu.connected?.();
        } catch (error) { outcome = `COULD NOT BREAK OR REPAIR IT: ${error.message.split("\n")[0]}`; }
        const caught = !/^(PASSED|COULD NOT)/.test(outcome) && reason.test(outcome);
        if (caught) unproven.delete(name);
        else bad += 1;
        say(`${caught ? "caught    " : "NOT CAUGHT"}  ${name}\n            broke: ${broken}\n            check: ${outcome}`);
    }
    for (const name of unproven) say(`NOT PROVEN  ${name}`);
    if (bad || unproven.size) process.exitCode = 1;
    else say(`All ${faultList.length} breaks were caught, covering all ${names.length} checks.`);
}

async function prove() {
    await breakEach(IMPLEMENTED, checks, proofs());
    // Checks must pass again once everything is repaired.
    await joinWithoutUdp();
    for (const name of [TONE_A, FALLBACK]) say(`repaired    ${name}: ${await checks[name]()}`);
}

async function check() {
    // The verdict fails a check that no fault has ever been written for.
    report({ faults: [...new Set(proofs().map(([name]) => name))] });
    for (const name of IMPLEMENTED) {
        let result;
        try {
            if (name === "offers_contain_only_relay_candidates") await joinWithoutUdp({ delayUdpForA: true });
            result = { status: "pass", detail: await checks[name]() };
        } catch (error) {
            result = { status: "fail", detail: error.message.split("\n")[0] };
        }
        report({ name, ...result });
        say(`${result.status.padEnd(15)}  ${name}: ${result.detail}`);
    }
    for (const name of NOT_IMPLEMENTED) {
        report({ name, status: "not implemented" });
        say(`not implemented  ${name}`);
    }
}

// Component proof using the production SFU and synthetic signaling.
async function checkRealSfu() {
    if (parts.sfu.stub) fail("expected the real SFU");
    const selected = [
        "clients_cannot_reach_the_sfu_directly", "offers_contain_only_relay_candidates",
        "a_hears_b_over_turn_udp", "b_falls_back_to_turn_tcp_when_udp_is_blocked",
        "mute_silences_and_unmute_restores", "a_dropped_socket_keeps_the_call",
        "removal_stops_media_at_the_sfu_and_only_for_that_seat", "every_end_stops_the_microphone"
    ];
    for (const name of selected) {
        if (name === "offers_contain_only_relay_candidates") await joinWithoutUdp({ delayUdpForA: true });
        const detail = await checks[name]();
        say(`pass  ${name}: ${detail}`);
    }
}

// The plugin's client code with its main process, and the whole real host behind it.
const kit = {
    browsers, fail, faults, hears, join, live, PACKET_LIMIT, recovers, REMOVAL_LIMIT, staysDown: service => staysDown(service), work, sfu: () => sfu, signaling: () => signaling, state, TONE, transport, turn: () => turn, waitForSilence
};
const clientChecks = {
    async a_lost_connection_resumes_the_same_call() {
        await joinBoth();
        await bothTones();
        const before = await Promise.all([transport("a"), transport("b")]);
        const people = async () => JSON.stringify((await state("a")).participants.map(({ member, slot }) => [member, slot]).sort());
        const room = await people();
        const { sockets, line } = signaling.window("a");
        const count = sockets.length;
        const from = Date.now();
        line.cut();
        await until("a second socket with the same seat", 5000, () => sockets.length > count && sockets.at(-1).resumed === true);
        await sleep(2000);
        for (const [name, tone] of [["a", TONE.b], ["b", TONE.a]]) {
            const tracks = await browsers[name].run(`return window.voiceProbe.samples(${from})`);
            // Whether the sound went on. How clean the tone is, bothTones says before and after.
            const goesOn = samples => samples.length > 30 && samples.every((sample, index) => sample.db > AUDIBLE && close(sample.hz, tone) &&
                (index === 0 || sample.at - samples[index - 1].at <= MAX_GAP));
            if (!tracks.some(goesOn)) fail(`the tone at ${name} did not go on: ${longestTone(tracks, tone)}`);
        }
        await inPhase("a", "connected", 3000);
        if (sockets.at(-1).joined !== "resume") fail("a joined again instead of resuming");
        const after = await Promise.all([transport("a"), transport("b")]);
        if (after.some((call, index) => call.peers !== before[index].peers)) fail("a client built a new connection");
        if (await live("a") !== 1) fail("a has not exactly one open microphone");
        if (await people() !== room) fail("a does not know the same room again");
        await bothTones();
        return `${sockets.length - count} new socket, both tones without a gap, same connections and the same room`;
    },

    async a_kick_ends_the_call_and_closes_the_microphone() {
        await joinBoth();
        await bothTones();
        const bystander = await transport("b");
        const asked = Date.now();
        if ((await signaling.remove("a")).voice) fail("the moderator heard of an open call although the SFU had closed it");
        const answered = Date.now();
        const closed = await until("the microphone of a closing", 1000, async () => await live("a") === 0);
        await sleep(3000);
        const { lastPacketAt, peers } = await transport("b");
        if (Math.abs(lastPacketAt - answered) > 6000) fail("the last packet time at b is not usable");
        if (lastPacketAt - answered > PACKET_LIMIT) fail(`b still got audio ${Math.round(lastPacketAt - answered)} ms after the answer to the kick`);
        await until("a staying out", 6000, async () => (await state("a")).phase === "idle" || "still trying");
        const { ended } = await state("a");
        if (!["session", "denied"].includes(ended)) fail(`a does not know that it is out: ${ended}`);
        await until("the panel of a saying why", 2000, async () => {
            const said = await browsers.a.run("return window.voiceScreens.text('panel')");
            return said.includes("You were kicked from this community.") || said;
        });
        if (peers !== bystander.peers || (await state("b")).phase !== "connected") fail("the kick also ended the call of b");
        if (await join("a").then(() => true, () => false)) fail("a joined again without a new sign-in");
        if (await live("a") !== 0) fail("the microphone of a is open after the refused join");
        await signaling.window("a").signIn();
        await join("a");
        await bothTones();
        if ((await transport("b")).peers !== bystander.peers) fail("b had to join again");
        return `answer after ${answered - asked} ms, last packet at b ${Math.round(lastPacketAt - answered)} ms after it, microphone closed ${closed} ms after it. a ended as ${ended} and came back only with a new sign-in`;
    },

    async a_kick_says_so_while_the_sfu_does_not_answer() {
        await joinBoth();
        await bothTones();
        const asked = Date.now();
        process.kill(sfu.pid, "SIGSTOP");
        let answer;
        try {
            answer = await signaling.remove("a");
        } finally {
            process.kill(sfu.pid, "SIGCONT");
        }
        const took = Date.now() - asked;
        if (answer.voice !== "closing") fail(`the moderator did not hear that the call was still open, after ${took} ms`);
        await until("the microphone of a closing", 1000, async () => await live("a") === 0);
        await waitForSilence("b");
        // Its one try to come back tells it that the sign-in is over.
        await until("a staying out", 6000, async () => (await state("a")).phase === "idle" || "still trying");
        await signaling.window("a").signIn();
        await joinBoth();
        await bothTones();
        return `saved and "closing" after ${took} ms, and silent once the SFU went on`;
    },

    async a_client_that_hears_nothing_of_its_kick_is_silent_too() {
        await joinBoth();
        await bothTones();
        const before = await transport("a");
        browsers.a.hold();
        await signaling.remove("a");
        const answered = Date.now();
        await sleep(3000);
        const [a, b] = await Promise.all([transport("a"), transport("b")]);
        if (a.sent - before.sent < 25) fail("a stopped sending by itself, so this shows nothing");
        for (const [name, { lastPacketAt }] of Object.entries({ a, b })) {
            if (lastPacketAt - answered > PACKET_LIMIT) fail(`${name} still got audio ${Math.round(lastPacketAt - answered)} ms after the answer`);
        }
        return `a went on sending, last packet at b ${Math.round(b.lastPacketAt - answered)} ms and at a ${Math.round(a.lastPacketAt - answered)} ms after the answer`;
    },

    async the_screens_join_show_the_room_and_leave() {
        await Promise.all([controls.leave("a"), controls.leave("b")]);
        const screen = (name, call, ...values) => browsers[name].run(`return window.voiceScreens.${call}(${values.map(value => JSON.stringify(value)).join()})`);
        await until("the button to join", 2000, async () => (await screen("a", "text", "view")).includes("The host of this community can hear the call."));
        if (await live("a") !== 0) fail("the microphone is open before the click");
        for (const name of ["a", "b"]) await screen(name, "know", ["a", "b"].map(other => ({ id: signaling.window(other).member.id, name: `Member ${other}` })));
        await joinBoth();
        await bothTones();
        await until("a seeing both, with a ring", 3000, async () => {
            const people = await screen("a", "people");
            return people.length === 2 && people[1].text.startsWith("Member b") && people[1].ring;
        });
        if (!(await screen("a", "text", "panel")).startsWith("Voice Connectedvoice-it / voice-it")) fail(`the panel says ${await screen("a", "text", "panel")}`);
        await screen("b", "press", "panel", "Deafen");
        await waitForSilence("a");
        await until("a seeing b muted and deafened", 2000, async () => (await screen("a", "people"))[1].text === "Member b, muted, deafened");
        await screen("b", "press", "view", "Unmute");
        await bothTones();
        await screen("a", "press", "panel", "Disconnect");
        const closed = await until("the microphone closing", 500, async () => await live("a") === 0, 10);
        await waitForSilence("b");
        await until("b alone", 1000, async () => (await screen("b", "people")).length === 1);
        if (await screen("a", "text", "panel") !== "") fail("the panel stays after leaving");
        // Discord's own call comes first.
        await screen("a", "discordCall", "1");
        await screen("a", "press", "view", "Join Voice");
        await sleep(500);
        if (await live("a") !== 0 || (await state("a")).phase !== "idle") fail("a joined beside a call in Discord");
        await screen("a", "discordCall", null);
        await join("a");
        await screen("a", "discordCall", "1");
        await until("the microphone closing for Discord", 500, async () => await live("a") === 0, 10);
        if (!(await screen("a", "text", "panel")).includes("you joined one in Discord")) fail("the panel does not say why");
        await screen("a", "discordCall", null);
        return `joined, saw the room, deafened and left with the buttons, microphone closed after ${closed} ms, and gave way to a call in Discord`;
    },

    async a_call_goes_on_while_another_view_is_open() {
        const window = signaling.window("a");
        await joinBoth();
        await bothTones();
        const before = await transport("a");
        await browsers.a.run("window.voiceScreens.show(false)");
        await window.act("hide");
        await sleep(3000);
        await bothTones();
        // Also a lost socket comes back, with the sign-in that no view has now.
        const count = window.sockets.length;
        window.line.cut();
        await until("a second socket with the same seat", 5000, () => window.sockets.length > count && window.sockets.at(-1).resumed === true);
        await bothTones();
        if ((await transport("a")).peers !== before.peers || await live("a") !== 1) fail("it is not the same call any more");
        if (!(await browsers.a.run("return window.voiceScreens.text('panel')")).startsWith("Voice Connected")) fail("the panel is gone");
        await window.signIn();
        await browsers.a.run("window.voiceScreens.show(true)");
        await bothTones();
        if (window.sockets.length !== count + 1) fail("coming back opened another socket");
        void window.act("signOut");
        const closed = await until("the microphone closing after signing out", 500, async () => await live("a") === 0, 10);
        await waitForSilence("b");
        await sleep(2000);
        if ((await state("a")).phase !== "idle") fail("a came back by itself");
        await window.signIn();
        return `both tones without a view, same connection after a cut line and after coming back, microphone closed ${closed} ms after signing out`;
    },

    async every_way_out_closes_the_microphone_and_the_seat() {
        const window = signaling.window("a");
        const ends = {
            "leaving the call": () => controls.leave("a"), "signing out": () => window.act("signOut")
        };
        const took = [];
        for (const [what, end] of Object.entries(ends)) {
            await joinBoth();
            await bothTones();
            if (await live("a") !== 1) fail("a has not exactly one open microphone");
            void end();
            took.push(`${what} ${await until(`the microphone closing after ${what}`, 500, async () => await live("a") === 0, 10)} ms`);
            await waitForSilence("b");
            await until("b seeing a go", 1000, async () => (await state("b")).participants.length === 1);
            const captures = await browsers.a.run("return window.voiceProbe.captures()");
            await sleep(2000);
            if (await browsers.a.run("return window.voiceProbe.captures()") !== captures) fail(`the microphone opened again after ${what}`);
            if ((await state("a")).phase !== "idle") fail(`a came back by itself after ${what}`);
            await window.signIn();
        }
        return `microphone closed after ${took.join(", ")}`;
    },

    async an_own_address_never_leaves_the_client() {
        await controls.leave("a");
        await policy("all");
        const error = await join("a").then(() => "it joined", reason => reason.message);
        await policy(null);
        if (!/the call ended: protocol/.test(error)) fail(`a page that offers its own addresses was not stopped: ${error.split("\n")[0]}`);
        const { candidates } = await browsers.a.run("return window.voiceProbe.offered()");
        if (!candidates.some(text => / typ host/.test(text))) fail("the page gathered no address of its own, so this shows nothing");
        const own = Object.entries({ a: signaling.window("a"), b: signaling.window("b") }).filter(([, { direct }]) => direct);
        if (own.length) fail(`own addresses were sent by ${own.map(([name]) => name).join(", ")}`);
        return `stopped in the main process, with ${candidates.length} candidates gathered`;
    },

    async the_page_never_got_a_bearer() {
        const windows = ["a", "b"].map(signaling.window);
        if (windows.some(({ bearers }) => !bearers.size)) fail("no bearer was used, so this shows nothing");
        if (windows.some(({ leaked }) => leaked)) fail("a bearer went to the page");
        const readies = windows.flatMap(({ sockets }) => sockets.map(socket => socket.readies));
        return `${windows.reduce((sum, { sockets }) => sum + sockets.length, 0)} sockets, up to ${Math.max(...readies) - 1} renewals on one`;
    }
};

async function checkClient() {
    const group = process.env.VOICE_IT_GROUP;
    const names = ACCEPTANCE[group];
    if (!names) fail(`there is no group "${group}"`);
    if (Object.values(parts).some(part => part.stub)) fail("expected the real parts");
    const all = { ...checks, ...clientChecks, ...accessChecks(kit), ...roomChecks(kit), ...leaseChecks(kit), ...networkChecks(kit), ...longChecks(kit) };
    const faultList = realProofs().filter(([name]) => names.includes(name));
    report({ group });
    report({ faults: [...new Set(faultList.map(([name]) => name))] });
    const wanted = process.env.VOICE_IT_CLIENT_CHECKS?.split(",").filter(Boolean);
    const chosen = names.filter(name => !wanted?.length || wanted.includes(name));
    if (proving) return breakEach(chosen, all, faultList.filter(([name]) => chosen.includes(name)));
    let called = false;
    for (const name of chosen) {
        // The checks before the first call need UDP everywhere.
        if (group === "calls" && !called && !/directly|refused/.test(name)) {
            called = true;
            await joinWithoutUdp({ delayUdpForA: true });
        }
        let result;
        try {
            result = { status: "pass", detail: await all[name]() };
        } catch (error) {
            result = { status: "fail", detail: error.message.split("\n")[0] };
            process.exitCode = 1;
        }
        report({ name, ...result });
        say(`${result.status.padEnd(4)}  ${name}: ${result.detail}`);
    }
}

// ---- memory ----

const memory = { peak: 0, chrome: 0, coturn: 0, sfu: 0, available: Infinity };
function available() { return Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024; }
function sampleMemory() {
    const now = { chrome: 0, coturn: 0, sfu: 0, other: 0 };
    for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
        try {
            const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
            const kind = name.startsWith("chrome") ? "chrome" : name === "turnserver" ? "coturn" : (name.startsWith("voice-it-stub") || name === "intercord-sfu") ? "sfu" : "other";
            now[kind] += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1] ?? 0) / 1024;
        } catch { /* The process ended while it was read. */ }
    }
    memory.peak = Math.max(memory.peak, now.chrome + now.coturn + now.sfu + now.other);
    for (const kind of ["chrome", "coturn", "sfu"]) memory[kind] = Math.max(memory[kind], now[kind]);
    memory.available = Math.min(memory.available, available());
}

// ---- main ----

const load = async (kind, fallback) => {
    const path = process.env[`VOICE_IT_${kind.toUpperCase()}`];
    const file = path ? resolve(path) : here(fallback);
    const module = await import(pathToFileURL(file).href);
    return { create: module.default, info: { path: file, stub: module.stub !== false } };
};
const [sfuPart, signalingPart, pagePart, turnPart] = await Promise.all(["sfu", "signaling", "page", "turn"].map(kind =>
    load(kind, kind === "page" ? "../parts/page.mjs" : `../parts/stub-${kind}.mjs`)));
const parts = { sfu: sfuPart.info, signaling: signalingPart.info, page: pagePart.info, turn: turnPart.info };
report({ parts });

process.env.LD_LIBRARY_PATH = libraries;
const idle = available();
const turnUrls = [];
try {
    createHost();
    turn = turnPart.create({ program: `${programs}/turnserver`, listen: TURN_ADDRESS, secret: turnSecret, spawnIn, kill, log, work });
    turnUrls.push(...turn.urls);
    if (turnUrls.length < 1 || turnUrls.length > 4) fail("the TURN part must name one to four addresses");
    if (turn.ports?.length !== 2 || !turn.ports.every(Number.isInteger)) fail("the TURN part must name the first and last port of its relays");
    await turn.createSfuNetwork();
    const env = { sfu: turn.sfu, turnSecret, turnUrls, spawnIn, kill, log, work };
    for (const name of Object.keys(PLACES)) writeTone(`${work}/${name}.wav`, TONE[name]);
    writeFileSync(`${work}/page.html`, "<!doctype html><title>voice-it</title>");
    await Promise.all([...Object.values(PLACES), turn.sfu].map(({ network, address }) => {
        const child = spawnIn(network, process.execPath, [here("reach.mjs"), "listen", address, PROBE_PORT]);
        return deadline(`listener in ${network}`, 5000, new Promise(done => child.stdout.once("data", done)));
    }));
    sfu = sfuPart.create(env);
    signaling = signalingPart.create(env, sfu);
    const voiceCode = await pagePart.create(env);
    for (const user of Object.keys(PLACES)) {
        browsers[user] = new Browser({
            network: PLACES[user].network, chrome: `${programs}/chrome-linux64/chrome`, work, sound: `${work}/${user}.wav`,
            connect: ({ send, closed }) => signaling.connect({ user, send, closed })
        });
    }
    await Promise.all([turn.start(), sfu.start().then(() => signaling.start()), ...Object.values(browsers).map(browser => browser.open(voiceCode))]);
    say("coturn, the SFU and both browsers are up");
    const sampler = setInterval(sampleMemory, 1000);
    await (mode === "prove" ? prove() : mode === "real-sfu" ? checkRealSfu() : mode === "client" ? checkClient() : check());
    sampleMemory();
    clearInterval(sampler);
    const mb = value => `${Math.round(value)} MB`;
    say(`peak memory ${mb(memory.peak)} (PSS; Chromium ${mb(memory.chrome)}, coturn ${mb(memory.coturn)}, SFU ${memory.sfu.toFixed(1)} MB), ` +
        `lowest available ${mb(memory.available)}, ${mb(idle)} before the start`);
    report({ end: true });
} catch (error) {
    say(`ERROR ${error.stack}`);
    for (const name of ["coturn", "sfu", "gateway"]) {
        try { say(`${name}: ${readFileSync(`${work}/${name}.log`, "utf8").trim().split("\n").slice(-5).join("\n        ")}`); } catch { /* It never started. */ }
    }
    process.exitCode = 1;
}
// Leaving ends the process namespace, and everything still running in it.
process.exit();
