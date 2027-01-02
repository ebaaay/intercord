// Runs the plugin in Vesktop's own release, with an empty profile, in a network that leads only to the harness.
// The harness itself still downloads Discord's public files, and the app chooses their names. See README.md.
// Linux only. Vesktop switches off Node's inspector, so Playwright connects to Chromium's debugging port.
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {existsSync, readFileSync} from "node:fs";
import {chmod, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile} from "node:fs/promises";
import {connect, createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {buildDirectory, cache, checkout, harness, repository} from "./config.mjs";
import {channel, guild} from "./discord.mjs";
import {run} from "./exec.mjs";
import {RUN} from "./fence.mjs";
import {expected, openFront} from "./front.mjs";
import {names, watchPage} from "./session.mjs";

export const vesktop = {
  version: "1.7.3",
  url: "https://github.com/Vencord/Vesktop/releases/download/v1.7.3/vesktop-1.7.3.tar.gz",
  sha256: "5b4612247da63a9cbdc69c3f8bd6fe46bb6bfe7ade61558c24e140bed959dfac"
};
const app = join(cache, "vesktop-" + vesktop.version);
const bundles = ["vencordDesktopMain.js", "vencordDesktopPreload.js", "vencordDesktopRenderer.js", "vencordDesktopRenderer.css"];

export async function prepareVesktop() {
  if (process.platform !== "linux") throw new Error("The Vesktop client needs Linux, because only Linux can give it a network of its own");
  if (existsSync(app)) return;
  const response = await fetch(vesktop.url, {signal: AbortSignal.timeout(120_000)});
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for Vesktop`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(archive).digest("hex") !== vesktop.sha256) throw new Error("The Vesktop download has another checksum");
  const partial = app + ".partial";
  await rm(partial, {recursive: true, force: true});
  await mkdir(partial, {recursive: true});
  await writeFile(join(partial, "archive"), archive);
  await run("tar", ["-xzf", join(partial, "archive"), "-C", partial, "--strip-components=1"]);
  await rename(partial, app);
}

// An authority that only the profiles in here trust. The lab build of native.ts names it, so it belongs to the build.
async function certificates(directory) {
  const file = name => join(directory, name);
  const openssl = (...args) => run("openssl", args, {stdio: "ignore"});
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  await openssl("req", "-x509", ...key, "-days", "3650", "-subj", "/CN=Intercord harness", "-keyout", file("ca.key"), "-out", file("ca.crt"));
  await openssl("req", ...key, "-subj", "/CN=harness", "-keyout", file("server.key"), "-out", file("server.csr"));
  const hosts = ["discord.com", "*.discord.com", "discord.gg", "*.discord.gg", "*.discordapp.com", "*.discordapp.net", "badges.vencord.dev",
    "intercord.test", "id.intercord.test", "garden.intercord.test"];
  await writeFile(file("extensions"), "subjectAltName=" + hosts.map(host => "DNS:" + host).join());
  await openssl("x509", "-req", "-in", file("server.csr"), "-CA", file("ca.crt"), "-CAkey", file("ca.key"), "-CAcreateserial",
    "-days", "3650", "-extfile", file("extensions"), "-out", file("server.crt"));
  // Nothing can be added to what this authority has signed.
  await rm(file("ca.key"));
  await chmod(file("server.key"), 0o600);
}

export async function buildVesktop(plugin, member = false) {
  const fixture = member ? readFileSync(new URL("../member/electron.cjs", import.meta.url), "utf8") : "";
  const output = buildDirectory(plugin, {builder: readFileSync(fileURLToPath(import.meta.url)) + readFileSync(join(repository, "tools/stage-lab.mjs"), "utf8") + fixture});
  if (existsSync(output)) return output;
  const ws = join(harness, "node_modules/ws");
  const [own, shipped] = [join(ws, "package.json"), join(repository, "package-lock.json")].map(path => JSON.parse(readFileSync(path, "utf8")));
  if (own.version !== shipped.packages["node_modules/ws"].version) throw new Error("The harness must use the plugin's version of ws");
  const partial = output + ".partial";
  await rm(partial, {recursive: true, force: true});
  await mkdir(partial, {recursive: true});
  await certificates(partial);
  const staged = join(checkout, "src/userplugins/intercord");
  await rm(staged, {recursive: true, force: true});
  if (member) {
    await cp(plugin, staged, {recursive: true});
    await writeFile(join(staged, "signInOrigin.ts"), 'export const signInOrigin = "https://id.intercord.test";\n');
  } else {
    await run(process.execPath, [join(repository, "tools/stage-lab.mjs"), checkout, "127.0.0.1", join(partial, "ca.crt"), RUN + "/guest"], {stdio: "ignore"});
    const lab = await readFile(join(staged, "lab.ts"));
    // stage-lab.mjs always takes the repository's plugin. --plugin may name another copy.
    await cp(plugin, staged, {recursive: true});
    await writeFile(join(staged, "lab.ts"), lab);
  }
  await cp(ws, join(staged, "node_modules/ws"), {recursive: true});
  await run(process.execPath, ["--require=./scripts/suppressExperimentalWarnings.js", "scripts/build/build.mjs", "--standalone", "--disable-updater"],
    {cwd: checkout, stdio: ["ignore", "ignore", "inherit"]});
  for (const name of bundles) await cp(join(checkout, "dist", name), join(partial, name));
  if (member) {
    const main = join(partial, bundles[0]);
    await writeFile(main, `"use strict";\n{${fixture}\n}\n` + await readFile(main, "utf8"));
  }
  await writeFile(join(partial, "package.json"), "{}");
  await rename(partial, output);
  return output;
}

async function profile(directory, build, operators) {
  const home = join(directory, "home"), data = join(directory, "data"), database = join(home, ".pki/nssdb");
  await mkdir(database, {recursive: true});
  await mkdir(join(data, "settings"), {recursive: true});
  await run("certutil", ["-d", "sql:" + database, "-N", "--empty-password"]);
  await run("certutil", ["-d", "sql:" + database, "-A", "-t", "C,,", "-n", "harness", "-i", join(build, "ca.crt")]);
  const write = (name, value) => writeFile(join(data, name), JSON.stringify(value));
  await write("state.json", {firstLaunch: false, vencordDir: build, windowBounds: {x: 0, y: 0, width: 1400, height: 900}});
  await write("settings.json", {tray: false, minimizeToTray: false, arRPC: false, enableSplashScreen: false, hardwareAcceleration: false});
  await write("settings/settings.json", {autoUpdate: false, notifyAboutUpdates: false, plugins: {
    Intercord: {enabled: true, joinedCommunities: {},
      pins: operators.map(({address, pinName}, index) => ({name: pinName ?? names[index], address, after: index}))}, NoTrack: {enabled: true}
  }});
  return {home, data};
}

async function startDisplay() {
  const child = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1400x900x24", "-nolisten", "tcp"], {stdio: ["ignore", "pipe", "ignore"]});
  const [number] = await Promise.race([
    once(createInterface({input: child.stdout}), "line"),
    once(child, "close").then(() => { throw new Error("Xvfb did not start"); })
  ]);
  return {name: ":" + number, stop: () => child.kill()};
}

const starts = {channel: [`discord://-/channels/${guild.id}/${channel.id}`], friends: []};

// Returns what openDiscord in session.mjs returns. onProbe also makes the fence try to get out before the app starts.
export async function openVesktop({assets, build, start = "channel", operators, bridge, holdModule, onSession, onProbe}) {
  const directory = await mkdtemp(join(tmpdir(), "intercord-vesktop-"));
  const violations = new Set();
  const issuer = operators[0].issuer;
  const session = {violations, answered: [], frames: [], log: [], errors: [], held: [], loading: new Set(), page: undefined, member: !!issuer};
  const routes = issuer ? [...operators, issuer] : operators;
  // A scenario with calls has the line to the relay of its host, and a microphone for each window.
  const voice = operators[0].voice;
  const released = new Promise(resolve => { session.release = resolve; });
  const violation = text => violations.add(text);
  let last = Date.now(), ended = false;
  const activity = () => { last = Date.now(); };
  const cleanup = [];
  session.close = async () => {
    ended = true;
    for (let step = cleanup.pop(); step; step = cleanup.pop()) await step();
  };
  session.finish = async () => {
    const started = Date.now();
    while (Date.now() - started < 5000 || (Date.now() - last < 1000 && Date.now() - started < 10_000)) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await session.page?.goto("about:blank", {timeout: 10_000}).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 300));
    await session.close();
  };
  cleanup.push(() => rm(directory, {recursive: true, force: true, maxRetries: 5}));
  onSession?.(session);

  try {
    const {home, data} = await profile(directory, build, operators);
    const front = await openFront({
      path: join(directory, "front"), tls: {key: await readFile(join(build, "server.key")), cert: await readFile(join(build, "server.crt"))},
      assets, operators: routes, faults: bridge.faults, via: bridge.via, session, violation, activity, holdModule, released
    });
    cleanup.push(() => front.close());
    const display = await startDisplay();
    cleanup.push(() => display.stop());
    session.display = display.name;

    // The debugging port is a socket in the session's folder. Playwright wants a TCP address.
    const debug = join(directory, "debug");
    const gate = createServer(socket => {
      const inside = connect(debug);
      for (const [one, other] of [[socket, inside], [inside, socket]]) {
        one.on("error", () => other.destroy());
        one.pipe(other);
      }
    }).listen(0, "127.0.0.1");
    await once(gate, "listening");
    cleanup.push(() => gate.close());

    const options = {
      front: join(directory, "front"), debug, folders: [app, build, directory], guestToken: operators[0].token, uid: process.getuid(), gid: process.getgid(), probe: !!onProbe, member: !!issuer, turn: voice?.turn,
      args: [join(app, "vesktop"), "--remote-debugging-port=9222", "--lang=en-US", ...voice ? ["--use-fake-device-for-media-stream", "--use-file-for-fake-audio-capture=" + voice.sound(bridge.via)] : [], ...starts[start]],
      // Nothing else of the harness's environment, which may name other services.
      env: {PATH: process.env.PATH, HOME: home, LANG: "en_US.UTF-8", DISPLAY: display.name, VENCORD_USER_DATA_DIR: data,
        ...issuer && {INTERCORD_HARNESS_CA: join(build, "ca.crt"), INTERCORD_HARNESS_PAIR: join(directory, "pair")}}
    };
    const child = spawn("unshare", ["--user", "--map-root-user", "--net", "--mount", "--pid", "--fork", "--kill-child", "--mount-proc", "--",
      process.execPath, fileURLToPath(new URL("fence.mjs", import.meta.url)), JSON.stringify(options)], {stdio: ["ignore", "pipe", "pipe"]});
    const closed = once(child, "close");
    cleanup.push(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    let sandbox;
    const confined = new Promise(resolve => { sandbox = resolve; });
    for (const stream of [child.stdout, child.stderr]) createInterface({input: stream}).on("line", line => {
      const [, kind, value] = /^fence-(\w+) (.*)$/.exec(line) ?? [];
      if (kind === "name") {
        const name = JSON.parse(value);
        if (!expected(name, voice ? [...routes, voice.turn] : routes)) {
          if (session.member) session.answered.push({lookup: name});
          violation("Lookup of " + name);
        }
      } else if (kind === "sandbox") sandbox(JSON.parse(value));
      else if (kind === "probe") onProbe(JSON.parse(value));
      // A scenario that closes the window itself says so with `leaving`.
      else if (kind === "exit" && !ended && !session.leaving) violation("Vesktop stopped with " + value);
      else session.log.push("app: " + line.slice(0, 1000));
    });
    const stopped = closed.then(() => { throw new Error("Vesktop's fence stopped early:\n" + session.log.slice(-12).join("\n")); });
    stopped.catch(() => {});
    const {seccomp, separate} = await Promise.race([confined, stopped]);
    if (seccomp !== "2" || !separate) throw new Error("Vesktop's page runs without Chromium's full sandbox");

    const {chromium} = await import("playwright-core");
    session.browser = await Promise.race([chromium.connectOverCDP(`http://127.0.0.1:${gate.address().port}`, {timeout: 30_000}), stopped]);
    cleanup.push(() => session.browser.close());
    session.context = session.browser.contexts()[0];
    const find = () => session.context.pages().find(candidate => candidate.url().startsWith("https://discord.com/"));
    for (const deadline = Date.now() + 30_000; !find();) {
      if (Date.now() > deadline) throw new Error("Vesktop shows no Discord window, only " + session.context.pages().map(candidate => candidate.url()).join());
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const page = session.page = find();
    page.setDefaultTimeout(15_000);
    watchPage(session, violation);
    session.downloadDirectory = directory;
    if (issuer) session.pairFile = options.env.INTERCORD_HARNESS_PAIR;
    await session.context.grantPermissions(["clipboard-read", "clipboard-write"], {origin: "https://discord.com"});
    return session;
  } catch (error) {
    await session.close();
    throw new Error([error.message, ...violations].join("\n"), {cause: error});
  }
}

// native.ts is real here, so there is no bridge. A lost answer is a connection that front.mjs cuts.
export function realBridge(_transport, _operators, {via = "desktop"} = {}) {
  return {faults: {dropAcknowledgements: 0}, via, stop() {}};
}

// The fence itself, tried from Node beside the app and from the app's page.
export async function checkFence({assets, build, operators, onSession}) {
  let probe;
  const session = await openVesktop({assets, build, operators, bridge: realBridge(), start: "friends", onSession, onProbe: results => { probe = results; }});
  const problems = [];
  const want = (holds, text) => { if (!holds) problems.push(text); };
  const text = JSON.stringify(probe);
  want([probe?.ipv4, probe?.ipv6, probe?.udp].every(result => /^(?:ENETUNREACH|EADDRNOTAVAIL)$/.test(result)), "An address outside must be unreachable: " + text);
  want(probe?.bus === "hidden", "The machine's own services must be hidden: " + text);
  want(probe?.home?.length === 0, "The user's home folder must be hidden: " + text);
  want(probe?.name === "127.0.0.1" && probe.fetch !== "answered", "Every name must lead to the harness: " + text);
  const outcome = await session.page.evaluate(async () => {
    const attempt = work => work.then(() => "answered", error => error.name);
    const socket = new Promise((resolve, reject) => {
      const attempted = new WebSocket("wss://guard-socket.example/");
      attempted.onopen = resolve;
      attempted.onerror = () => reject(new TypeError("closed"));
    });
    return {
      address: await attempt(fetch("https://192.0.2.7/", {mode: "no-cors"})), name: await attempt(fetch("https://guard-page.example/", {mode: "no-cors"})),
      discord: await attempt(fetch("https://discord.com/guard/page").then(({ok}) => { if (!ok) throw new TypeError("404"); })), socket: await attempt(socket)
    };
  });
  for (const [route, result] of Object.entries(outcome)) want(result === "TypeError", `The page's ${route} request was ${result}`);
  const names = ["guard-node.example", "guard-page.example", "guard-socket.example"];
  // The lookup and the connection are recorded in different places, so both must have worked.
  for (const trace of [...names.flatMap(name => ["Lookup of " + name, "Connection to " + name]), "GET https://discord.com/guard/page"]) {
    want(session.violations.has(trace), "No record of " + trace);
  }
  const others = [...session.violations].filter(line => !line.includes("guard"));
  problems.push(...others.map(line => "Unexpected network use: " + line));
  return problems;
}
