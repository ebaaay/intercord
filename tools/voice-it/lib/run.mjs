// The harness itself. It runs on the TURN host inside the sandbox; run.sh starts it.
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { openSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { IMPLEMENTED, NOT_IMPLEMENTED } from "./checks.mjs";
import { Browser } from "./browser.mjs";
import { HOST, PEER, addCable, createNetworks, kill, spawnIn } from "./net.mjs";
import { deadline, sleep, until } from "./util.mjs";

const [mode, work] = process.argv.slice(2);
const programs = process.env.VOICE_IT_DIR;
const libraries = `${programs}/root/usr/lib/x86_64-linux-gnu`;
const here = name => fileURLToPath(new URL(name, import.meta.url));
const started = Date.now();
const say = text => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s  ${text}`);
const report = line => writeSync(3, JSON.stringify(line) + "\n");
const log = name => openSync(`${work}/${name}.log`, "a");

const AUDIBLE = -50;
const SILENT = -70;
const REMOVAL_LIMIT = 1000;
const PROBE_PORT = 40999;
const CHANNEL = "voice-it";
const TONE = { a: 440, b: 880 };
const TURN = { a: `turn:${HOST.a}:3478?transport=udp`, b: `turn:${HOST.b}:3478?transport=tcp` };
const turnSecret = randomBytes(24).toString("hex");
const faults = {};

function fail(message) { throw new Error(message); }

function writeTone(file, hz) {
    const count = 2 * 48_000;
    const data = Buffer.alloc(44 + count * 2);
    data.write("RIFF", 0);
    data.writeUInt32LE(36 + count * 2, 4);
    data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(48_000, 24);
    data.writeUInt32LE(96_000, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write("data", 36);
    data.writeUInt32LE(count * 2, 40);
    for (let at = 0; at < count; at += 1) data.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * hz * at / 48_000)), 44 + at * 2);
    writeFileSync(file, data);
}

// ---- coturn ----

const coturn = {
    child: null,
    async start(extra = []) {
        this.child = spawn(`${programs}/turnserver`, [
            "-n", "--use-auth-secret", `--static-auth-secret=${turnSecret}`, "--realm=intercord.test",
            `--listening-ip=${HOST.a}`, `--listening-ip=${HOST.b}`, `--relay-ip=${HOST.sfu}`,
            "--min-port=49160", "--max-port=49200",
            "--denied-peer-ip=0.0.0.0-255.255.255.255", `--allowed-peer-ip=${PEER.sfu}`, ...extra,
            "--no-tcp-relay", "--no-tls", "--no-cli", "--no-multicast-peers",
            "--log-file=stdout", "--simple-log", `--pidfile=${work}/turnserver.pid`
        ], { stdio: ["ignore", log("coturn"), log("coturn")] });
        for (const address of [HOST.a, HOST.b]) {
            await until("coturn listening", 5000, () => new Promise(done => {
                const socket = connect({ host: address, port: 3478 });
                socket.on("connect", () => { socket.destroy(); done(true); }).on("error", () => done(false));
            }));
        }
    },
    kill() { return kill(this.child); }
};

function runNode(network, script, args) {
    const command = [here(script), ...args];
    const child = network ? spawnIn(network, process.execPath, command) : spawn(process.execPath, command);
    let output = "";
    let errors = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { errors += chunk; });
    return deadline(script, 15_000, new Promise((done, reject) => child.on("exit", code => {
        if (code === 0) done(JSON.parse(output));
        else reject(new Error(`${script} failed: ${errors.trim().split("\n").find(line => line.includes("Error")) ?? code}`));
    })));
}

// ---- what a client hears ----

const lastSamples = async (browser, count = 4) =>
    (await browser.run("return window.voiceProbe.samples(Date.now() - 1000)")).map(samples => samples.slice(-count));
const close = (hz, wanted) => Math.abs(hz - wanted) <= 15;

// True once the client hears this tone and nothing else, otherwise a description of what it hears.
async function hearsOnly(browser, wanted) {
    const tracks = (await lastSamples(browser)).filter(samples => samples.some(sample => sample.db > SILENT));
    const exact = tracks.length === 1 && tracks[0].length === 4 &&
        tracks[0].every(sample => sample.db > AUDIBLE && close(sample.hz, wanted));
    if (exact) return true;
    return tracks.length === 0 ? "silence" : tracks.map(samples => `${samples.at(-1).hz} Hz at ${samples.at(-1).db} dB`).join(" and ");
}
const waitForTone = (name, wanted, ms = 6000) =>
    until(`${name} hearing only ${wanted} Hz`, ms, () => hearsOnly(browsers[name], wanted));
const waitForSilence = (name, ms = 4000) => until(`silence at ${name}`, ms, async () => {
    const tracks = await lastSamples(browsers[name]);
    if (tracks.length === 0 || tracks.some(samples => samples.length < 4)) return "no readings";
    return tracks.flat().every(sample => sample.db <= SILENT) || "still audible";
});
const transport = name => browsers[name].run("return window.voiceProbe.transport()");

// ---- seats ----

const browsers = {};
let sfu, signaling;

async function join(name) {
    const browser = browsers[name];
    browser.frames.length = 0;
    browser.connect(send => signaling.connect({ user: name, turnUrl: faults.turnUrl?.[name] ?? TURN[name], send }));
    await deadline(`${name} joining`, 10_000, browser.run(`await window.voiceClient.join(${JSON.stringify(CHANNEL)})`));
}
const joinBoth = () => Promise.all([join("a"), join("b")]);

// ---- checks ----

async function noPath(from, to) {
    const [direct, listener, turn] = await Promise.all([
        runNode(from, "reach.mjs", ["try", PEER[to], PROBE_PORT]),
        runNode(null, "reach.mjs", ["try", PEER[to], PROBE_PORT]),
        new Promise(done => {
            const child = spawnIn(from, process.execPath, ["-e",
                `require("net").connect(3478,"${HOST[from]}").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`]);
            child.on("exit", code => done(code === 0));
        })
    ]);
    if (!listener.udp || !listener.tcp) fail(`the listener in network ${to} does not answer, so silence proves nothing`);
    if (!turn) fail(`client ${from} cannot reach coturn, so silence proves nothing`);
    const open = Object.keys(direct).filter(kind => direct[kind]);
    if (open.length) fail(`${from} reached ${to} directly over ${open.join(" and ")}`);
    return `${from} to ${to}`;
}

const checks = {
    async clients_cannot_reach_each_other_directly() {
        const paths = await Promise.all([noPath("a", "b"), noPath("b", "a")]);
        return `UDP and TCP blocked: ${paths.join(", ")}. The same listeners answer the TURN host`;
    },

    async clients_cannot_reach_the_sfu_directly() {
        const paths = await Promise.all([noPath("a", "sfu"), noPath("b", "sfu")]);
        return `UDP and TCP blocked: ${paths.join(", ")}. The same listener answers the TURN host`;
    },

    async relay_to_another_peer_is_refused() {
        const other = { a: "b", b: "a" };
        await Promise.all(["a", "b"].map(async name => {
            const username = `${Math.floor(Date.now() / 1000) + 60}:probe-${name}`;
            const password = createHmac("sha1", turnSecret).update(username).digest("base64");
            const refused = [PEER[other[name]], PEER[name], HOST.sfu, "127.0.0.1"];
            const answers = await runNode(name, "turn-probe.mjs", [HOST[name], username, password, PROBE_PORT, PEER.sfu, ...refused]);
            const allowed = answers[PEER.sfu];
            if (allowed.permission !== 0 || allowed.channel !== 0 || !allowed.echoed) fail(`relay to the SFU does not work: ${JSON.stringify(allowed)}`);
            for (const peer of refused) {
                const { permission, channel, echoed } = answers[peer];
                if (permission !== 403 || channel !== 403 || echoed) fail(`relay from ${name} to ${peer} was not refused: ${JSON.stringify(answers[peer])}`);
            }
        }));
        return "403 for the other client, itself, the TURN host and loopback. The SFU address is relayed";
    },

    async offers_contain_only_relay_candidates() {
        const counts = [];
        for (const name of ["a", "b"]) {
            const { candidates, sdp } = await browsers[name].run("return window.voiceProbe.offered()");
            const wire = browsers[name].frames.join("\n");
            // What the browser gathered, what it put in the offer, and what really left the page.
            for (const [where, text] of [["gathered", candidates.join("\n")], ["offer", sdp], ["wire", wire]]) {
                const types = [...text.matchAll(/ typ (\w+)/g)].map(match => match[1]);
                if (types.length === 0) fail(`${name}: no candidates in ${where}`);
                const other = types.filter(type => type !== "relay");
                if (other.length) fail(`${name}: ${where} contains ${[...new Set(other)].join(", ")} candidates`);
                if (where === "offer") counts.push(`${name} ${types.length}`);
            }
        }
        return `relay candidates per offer: ${counts.join(", ")}`;
    },

    a_hears_b_over_turn_udp: () => hearsOver("a", TONE.b, "udp"),
    b_hears_a_over_turn_tcp: () => hearsOver("b", TONE.a, "tcp"),

    async mute_silences_and_unmute_restores() {
        await waitForTone("b", TONE.a).catch(error => fail(`no level to mute: ${error.message}`));
        const before = (await lastSamples(browsers.b)).flat().filter(sample => sample.db > AUDIBLE);
        await browsers.a.run("await window.voiceClient.setMuted(true)");
        const muted = await waitForSilence("b").catch(error => fail(`mute did not silence a: ${error.message}`));
        const from = Date.now();
        await sleep(1200);
        const quiet = (await browsers.b.run(`return window.voiceProbe.samples(${from})`));
        if (quiet.some(samples => samples.length < 12 || samples.at(-1).clock - samples[0].clock < 0.5)) fail("the analyser stopped while a was muted");
        const peak = Math.max(...quiet.flat().map(sample => sample.db));
        if (peak > SILENT) fail(`a was audible while muted, at ${peak} dB`);
        const reverse = await hearsOnly(browsers.a, TONE.b);
        if (reverse !== true) fail(`a stopped hearing b while muted: ${reverse}`);
        await browsers.a.run("await window.voiceClient.setMuted(false)");
        const back = await waitForTone("b", TONE.a, 3000).catch(error => fail(`unmute did not restore a: ${error.message}`));
        const after = (await lastSamples(browsers.b)).flat().filter(sample => sample.db > AUDIBLE);
        if (Math.abs(after.at(-1).db - before.at(-1).db) > 3) fail(`the level came back at ${after.at(-1).db} dB instead of ${before.at(-1).db} dB`);
        return `level at b: ${before.at(-1).db} dB, muted ${peak} dB after ${muted} ms, unmuted ${after.at(-1).db} dB after ${back} ms`;
    },

    async removal_stops_media_at_the_sfu() {
        await Promise.all([waitForTone("a", TONE.b), waitForTone("b", TONE.a)]);
        const before = await transport("a");
        // From here a is told nothing, so only the SFU can end the call. A modified client would behave the same.
        browsers.a.held = true;
        await deadline("the removal", 5000, signaling.remove("a"));
        const acknowledged = Date.now();
        await sleep(3000);
        const now = Date.now();
        const [a, b, atA, atB] = await Promise.all([transport("a"), transport("b"),
            browsers.a.run("return window.voiceProbe.samples(0)"), browsers.b.run("return window.voiceProbe.samples(0)")]);
        if (a.sent - before.sent < 25) fail("a stopped sending by itself, so this shows nothing about the SFU");
        const delays = { a: a.lastPacketAt - acknowledged, b: b.lastPacketAt - acknowledged };
        for (const [name, delay] of Object.entries(delays)) {
            // The clock check: a wrong timestamp base must not look like an early stop.
            if (Math.abs(delay) > now - acknowledged + 2000) fail(`the last packet time at ${name} is not usable: ${delay} ms`);
            if (delay > REMOVAL_LIMIT) fail(`${name} still received media ${Math.round(delay)} ms after the acknowledgement`);
        }
        const lastHeard = tracks => Math.max(...tracks.flat().filter(sample => sample.db > SILENT).map(sample => sample.at)) - acknowledged;
        const heard = Math.max(lastHeard(atA), lastHeard(atB));
        if (heard > REMOVAL_LIMIT) fail(`audio was still heard ${heard} ms after the acknowledgement`);
        return `last packet at b ${Math.round(delays.b)} ms and at a ${Math.round(delays.a)} ms after the acknowledgement, last sound ${heard} ms. a kept sending`;
    },

    media_returns_after_an_sfu_restart: () => survives("the SFU", sfu),
    media_returns_after_a_coturn_restart: () => survives("coturn", {
        kill: () => coturn.kill(), start: () => coturn.start(), get pid() { return coturn.child.pid; }
    })
};

async function hearsOver(name, tone, protocol) {
    const wait = await waitForTone(name, tone);
    const { type, protocol: used } = await transport(name);
    if (type !== "relay" || used !== protocol) fail(`${name} is connected through ${type} over ${used}, not relay over ${protocol}`);
    const { hz, db } = (await lastSamples(browsers[name])).flat().findLast(sample => sample.db > AUDIBLE);
    return `heard ${hz} Hz (${tone} sent) at ${db} dB, relay over ${used}, ${wait} ms after the check began`;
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
    await Promise.all([waitForTone("a", TONE.b), waitForTone("b", TONE.a)]);
    const heard = Date.now();
    if ((await transport("a")).peers <= before.peers) fail("the old connection was reused");
    return `silent ${silent} ms after the kill, both tones back ${heard - rejoined} ms after rejoining`;
}

// ---- proofs: break one thing, and the check must fail for that reason ----

const mic = (name, microphone) => browsers[name].run(`window.voiceProbe.microphone = ${JSON.stringify(microphone)}`);
const policy = value => browsers.a.run(`window.voiceProbe.policy = ${JSON.stringify(value)}`);
const replaceMute = body => browsers.a.run(`window.realMute = window.voiceClient.setMuted; window.voiceClient.setMuted = ${body}`);
const restoreMute = () => browsers.a.run("window.voiceClient.setMuted = window.realMute");
const replaceRemoval = remove => {
    const real = signaling.remove;
    signaling.remove = name => remove(() => real.call(signaling, name));
    return () => { signaling.remove = real; };
};

const proofs = [
    ["clients_cannot_reach_each_other_directly", "a cable between the two client networks",
        () => addCable("a", "b"), /reached . directly over udp and tcp/],
    ["clients_cannot_reach_the_sfu_directly", "a cable from client b to the SFU",
        () => addCable("b", "sfu"), /b reached sfu directly over udp and tcp/],
    ["relay_to_another_peer_is_refused", "coturn also allows the client networks", async () => {
        await coturn.kill();
        await coturn.start([`--allowed-peer-ip=${PEER.a}`, `--allowed-peer-ip=${PEER.b}`]);
        return async () => { await coturn.kill(); await coturn.start(); };
    }, /was not refused/],
    ["offers_contain_only_relay_candidates", "a client that ignores the relay-only setting", async () => {
        await policy("all");
        await joinBoth();
        return () => policy(null);
    }, /contains host/],
    ["a_hears_b_over_turn_udp", "b sends 660 Hz", async () => {
        await mic("b", { hz: 660, gain: 0.3 });
        await joinBoth();
        return () => mic("b", null);
    }, /last: 6[56]\d Hz/],
    ["b_hears_a_over_turn_tcp", "b connects to TURN over UDP", async () => {
        faults.turnUrl = { b: TURN.b.replace("tcp", "udp") };
        await joinBoth();
        return () => { faults.turnUrl = null; };
    }, /relay over udp, not relay over tcp/],
    ["b_hears_a_over_turn_tcp", "a sends silence, although packets still flow", async () => {
        await mic("a", { hz: 440, gain: 0 });
        await joinBoth();
        return () => mic("a", null);
    }, /last: silence/],
    ["mute_silences_and_unmute_restores", "the mute button does nothing", async () => {
        await joinBoth();
        await replaceMute("async () => {}");
        return restoreMute;
    }, /mute did not silence a/],
    ["mute_silences_and_unmute_restores", "unmute does nothing", async () => {
        await joinBoth();
        await replaceMute("async muted => { if (muted) await window.realMute(true); }");
        return restoreMute;
    }, /unmute did not restore a/],
    ["mute_silences_and_unmute_restores", "a is silent before muting (the audit's false pass)", async () => {
        await mic("a", { hz: 440, gain: 0 });
        await joinBoth();
        return () => mic("a", null);
    }, /no level to mute/],
    ["removal_stops_media_at_the_sfu", "the removal is acknowledged but not done", async () => {
        await joinBoth();
        return replaceRemoval(async () => {});
    }, /still received media/],
    ["removal_stops_media_at_the_sfu", "the seat goes 1.5 s after the acknowledgement", async () => {
        await joinBoth();
        return replaceRemoval(async real => { setTimeout(() => void real().catch(() => {}), 1500); });
    }, /still received media 1[4-9]\d\d ms/],
    ["media_returns_after_an_sfu_restart", "the SFU stays down", () => {
        faults.keepDown = true;
        return async () => { faults.keepDown = false; await sfu.start(); };
    }, /could not rejoin/],
    ["media_returns_after_a_coturn_restart", "coturn stays down", () => {
        faults.keepDown = true;
        return async () => { faults.keepDown = false; await coturn.start(); };
    }, /could not rejoin/]
];

async function prove() {
    const unproven = new Set(IMPLEMENTED);
    let bad = 0;
    for (const [name, broken, apply, reason] of proofs) {
        const restore = await apply();
        let outcome = "PASSED";
        try { await checks[name](); } catch (error) { outcome = error.message.split("\n")[0]; }
        await restore();
        const caught = reason.test(outcome);
        if (caught) unproven.delete(name);
        else bad += 1;
        say(`${caught ? "caught    " : "NOT CAUGHT"}  ${name}\n            broke: ${broken}\n            check: ${outcome}`);
    }
    // The same checks must pass again once everything is repaired.
    await joinBoth();
    for (const name of ["a_hears_b_over_turn_udp", "b_hears_a_over_turn_tcp"]) say(`repaired    ${name}: ${await checks[name]()}`);
    for (const name of unproven) say(`NOT PROVEN  ${name}`);
    if (bad || unproven.size) process.exitCode = 1;
    else say(`All ${proofs.length} breaks were caught, covering all ${IMPLEMENTED.length} implemented checks.`);
}

async function check() {
    const joins = new Set(["offers_contain_only_relay_candidates", "media_returns_after_an_sfu_restart"]);
    for (const name of IMPLEMENTED) {
        let result;
        try {
            if (joins.has(name) && name.startsWith("offers")) await joinBoth();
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

// ---- memory ----

const memory = { peak: 0, chrome: 0, coturn: 0, sfu: 0, available: Infinity };
function available() { return Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024; }
function sampleMemory() {
    const now = { chrome: 0, coturn: 0, sfu: 0, other: 0 };
    for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
        try {
            const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
            const kind = name.startsWith("chrome") ? "chrome" : name === "turnserver" ? "coturn" : name.startsWith("voice-it-stub") ? "sfu" : "other";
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
    const module = await import(path ? pathToFileURL(resolve(path)).href : new URL(fallback, import.meta.url).href);
    return { create: module.default, info: { name: path ?? fallback.replace("../parts/", ""), stub: module.stub !== false } };
};
const [sfuPart, signalingPart, pagePart] = await Promise.all([
    load("sfu", "../parts/stub-sfu.mjs"), load("signaling", "../parts/stub-signaling.mjs"), load("page", "../parts/stub-page.mjs")
]);
const parts = { sfu: sfuPart.info, signaling: signalingPart.info, page: pagePart.info };
report({ parts });
say(`parts: ${Object.entries(parts).map(([kind, part]) => `${kind}=${part.name}${part.stub ? " (stub)" : ""}`).join(", ")}`);

process.env.LD_LIBRARY_PATH = libraries;
const idle = available();
const env = { spawnIn, kill, log, work, address: PEER.sfu, turnSecret, turnRelayAddress: HOST.sfu };
try {
    createNetworks();
    for (const name of ["a", "b"]) writeTone(`${work}/${name}.wav`, TONE[name]);
    writeFileSync(`${work}/page.html`, "<!doctype html><title>voice-it</title>");
    await Promise.all(["a", "b", "sfu"].map(network => {
        const child = spawnIn(network, process.execPath, [here("reach.mjs"), "listen", PEER[network], PROBE_PORT]);
        return deadline(`listener in ${network}`, 5000, new Promise(done => child.stdout.once("data", done)));
    }));
    sfu = sfuPart.create(env);
    signaling = signalingPart.create(env, sfu);
    const voiceCode = await pagePart.create(env);
    for (const network of ["a", "b"]) {
        browsers[network] = new Browser({ network, chrome: `${programs}/chrome-linux64/chrome`, work, sound: `${work}/${network}.wav` });
    }
    await Promise.all([coturn.start(), sfu.start().then(() => signaling.start()), ...Object.values(browsers).map(browser => browser.open(voiceCode))]);
    say("coturn, the SFU and both browsers are up");
    const sampler = setInterval(sampleMemory, 1000);
    await (mode === "prove" ? prove() : check());
    sampleMemory();
    clearInterval(sampler);
    await signaling.stop();
    const mb = value => `${Math.round(value)} MB`;
    say(`peak memory ${mb(memory.peak)} (PSS; Chromium ${mb(memory.chrome)}, coturn ${mb(memory.coturn)}, SFU ${memory.sfu.toFixed(1)} MB), ` +
        `lowest available ${mb(memory.available)}, ${mb(idle)} before the start`);
    report({ end: true });
} catch (error) {
    say(`ERROR ${error.stack}`);
    for (const name of ["coturn", "sfu"]) {
        try { say(`${name}: ${readFileSync(`${work}/${name}.log`, "utf8").trim().split("\n").slice(-5).join("\n        ")}`); } catch { /* It never started. */ }
    }
    process.exitCode = 1;
}
// Leaving ends the process namespace, and everything still running in it.
process.exit();
