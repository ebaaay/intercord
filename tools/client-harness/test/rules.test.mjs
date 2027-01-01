// Offline checks of the rules that decide a run. They need no browser, gateway or network.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {connect, createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {connect as tls} from "node:tls";
import {pathToFileURL} from "node:url";
import {buildDirectory} from "../lib/config.mjs";
import {account} from "../lib/discord.mjs";
import {diagnose, gatewayStage} from "../lib/diagnose.mjs";
import {driftProblems} from "../lib/drift.mjs";
import {findLeaks, operatorData} from "../lib/leaks.mjs";
import {lastRoutes, routes} from "../lib/guard.mjs";
import {withLimit} from "../lib/limit.mjs";
import {Assets, buildNumber, classify} from "../lib/network.mjs";
import {readJson} from "../lib/operator.mjs";
import {checkList, loadScenarios, partOf, verdict} from "../lib/scenarios.mjs";
import {expectedWhileLeaving, fromPlugin, launchFailure, requireQuiet, requireSandbox} from "../lib/session.mjs";
import {openTrap} from "../lib/trap.mjs";
import {helpers, required as member} from "../member/index.mjs";
import {diagnostics, required} from "../scenarios/index.mjs";

test("only the app document and plain asset GETs may reach Discord", () => {
  assert.equal(classify("GET", "https://discord.com/assets/web.0123456789abcdef.js", "script"), "asset");
  assert.equal(classify("GET", "https://discord.com/channels/@me", "document"), "document");
  assert.equal(classify("GET", "https://discord.com/api/v9/users/@me", "xhr"), "local");
  const overrides = "https://discord.com/__development/build_overrides";
  assert.equal(classify("GET", overrides, "xhr"), "blocked");
  assert.equal(classify("GET", overrides, "xhr", true), "local");
  assert.equal(classify("POST", overrides, "xhr", true), "blocked");
  assert.equal(classify("POST", "https://discord.com/api/v9/science", "fetch"), "local");
  for (const [method, address, type] of [
    ["POST", "https://discord.com/assets/web.0123456789abcdef.js", "fetch"],
    ["GET", "https://discord.com/assets/web.js?token=x", "script"],
    ["GET", "https://discord.com/assets/../api", "script"],
    ["GET", "https://discord.com/channels/@me", "fetch"],
    ["GET", "https://discord.com/channels/@me?x=1", "document"],
    ["GET", "http://discord.com/assets/web.js", "script"],
    ["GET", "https://discord.com:8443/assets/web.js", "script"],
    ["GET", "https://cdn.discordapp.com/avatars/1/2.png", "image"],
    ["POST", "https://cdn.discordapp.com/detectables/games-v1.json", "xhr"],
    ["GET", "https://discord.com.example.test/assets/web.js", "script"],
    ["GET", "https://intercord.test/v1/channels/general/messages", "fetch"]
  ]) assert.equal(classify(method, address, type), "blocked", `${method} ${address}`);
});

test("of Discord's picture server only a member's picture is answered, and only for a member", () => {
  const picture = "https://cdn.discordapp.com/avatars/81/a_0123456789abcdef0123456789abcdef.png?size=80";
  assert.equal(classify("GET", picture, "image", true), "local");
  for (const [method, address, member] of [["GET", picture, false], ["POST", picture, true], ["GET", picture + "&x=1", true],
    ["GET", picture.replace("size=80", "size=4096"), true], ["GET", picture.replace("/81/", "/81/../"), true],
    ["GET", picture.replace("discordapp.com", "discordapp.net"), true]
  ]) assert.equal(classify(method, address, "image", member), "blocked", `${method} ${address}`);
});

test("the downloader refuses anything but assets", async () => {
  const assets = new Assets();
  await assert.rejects(assets.get("https://discord.com/api/v9/users/@me"), /Refused/);
  await assert.rejects(assets.get("https://example.test/assets/web.js"), /Refused/);
  assert.deepEqual(assets.requests, []);
});

test("a run passes only when every listed name has a passing result", () => {
  const pass = name => ({name, passed: true});
  assert.equal(verdict(["a", "b"], [pass("a"), pass("b")]).passed, true);
  assert.deepEqual(verdict(["a", "b"], [pass("a")]), {missing: ["b"], passed: false});
  assert.equal(verdict(["a"], [{name: "a", passed: false}]).passed, false);
  assert.equal(verdict(["a"], [{name: "a"}]).passed, false);
});

test("the scenario list and files must agree", async t => {
  const listed = [...required, ...diagnostics];
  const loaded = await loadScenarios(new URL("../scenarios/", import.meta.url), listed);
  assert.deepEqual(loaded.map(({name}) => name), listed);
  // These import the client and identity fixtures, whose packages this test does without.
  checkList(new URL("../member/", import.meta.url), member, helpers);

  const directory = await mkdtemp(join(tmpdir(), "harness-scenarios-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const url = pathToFileURL(directory + "/");
  await writeFile(join(directory, "one.mjs"), 'export const title = "One"; export function run() {}');
  await writeFile(join(directory, "empty.mjs"), "");
  await assert.rejects(loadScenarios(url, ["one"]), /empty is not in/);
  await assert.rejects(loadScenarios(url, ["one", "empty", "gone"]), /gone has no file/);
  await assert.rejects(loadScenarios(url, ["one", "empty"]), /empty must export/);
  await assert.rejects(loadScenarios(url, ["one", "empty", "one"]), /listed twice/);
  checkList(url, ["one"], ["empty"]);
  assert.throws(() => checkList(url, ["one"], ["empty", "gone"]), /gone has no file/);
});

test("a read waits when the host says so, and a failure names the path and status", async () => {
  const asked = async (...answers) => {
    let count = 0;
    const result = await readJson(async () => new Response(...answers[Math.min(count++, answers.length - 1)]), "/guild").catch(error => error.message);
    return [result, count];
  };
  const early = ['{"retry_after": 0.05}', {status: 429}];
  const begun = performance.now();
  assert.deepEqual(await asked(early, early, ['{"id": "70"}']), [{id: "70"}, 3]);
  assert.ok(performance.now() - begun >= 90, "Both waits must pass");
  assert.deepEqual(await asked(early), ["/guild answered 429", 5]);
  assert.deepEqual(await asked(["<html>", {status: 502}]), ["/guild answered 502", 1]);
  assert.deepEqual(await asked([null, {status: 503}]), ["/guild answered 503", 1]);
});

test("the parts of a run hold every scenario once", () => {
  for (const parts of [1, 2, 4, member.length]) {
    const names = Array.from({length: parts}, (_, index) => partOf(member, `${index + 1}/${parts}`)).flat();
    assert.deepEqual(names.sort(), [...member].sort());
  }
  for (const text of ["0/4", "5/4", "1", "1/0", "a/b", "1/4/4", `${member.length + 1}/${member.length + 1}`]) assert.throws(() => partOf(member, text), /--part/, text);
});

const role = {id: "71", name: "Owner"};
function fakeOperator() {
  const guild = {
    id: "70", name: "Retro Games", roles: [role], members: [{user: {id: "72", username: "ren_id", global_name: "Ren"}}],
    channels: [{id: "73", type: 4, name: "Platforms", topic: null}, {id: "74", type: 0, name: "sega", intercord_id: "sega_id", topic: "Dreamcast and older"}]
  };
  const history = {74: [{id: "76", intercord_id: "sega-2", content: 'He said "hi" now'}, {id: "75", intercord_id: "sega-1", content: "An older message"}]};
  return {host: "intercord.test", token: "guest-token", received: [], connections: [], community: async () => "community-1", guild: async () => guild, history: async id => history[id]};
}

test("everything an operator stores is searched for in Discord's traffic", async () => {
  const operator = fakeOperator();
  const session = {answered: [], frames: []};
  const data = await operatorData(operator);
  const leaks = () => findLeaks({operators: [operator], data, sessions: [session], assets: {requests: []}});
  assert.deepEqual(leaks(), []);

  // Short names are part of ordinary words, which are not leaks.
  session.answered = [{method: "POST", url: "https://discord.com/api/v9/x", body: JSON.stringify({current: "children", megasega: 1740})}];
  assert.deepEqual(leaks(), []);
  for (const [value, name] of [
    ["sega", "channel name sega"], ["Platforms", "channel name Platforms"], ["Ren", "member name Ren"], ["72", "member ID of Ren"], ["ren_id", "member ID of Ren"], ["sega_id", "channel ID of sega"],
    ["Dreamcast and older", "topic of sega"], ["An older message", 'message "An older message"'], ["sega-1", "message ID sega-1"],
    ['He said "hi" now', 'message "He said "hi" now"'], ["community-1", "community ID"], ["guest-token", "guest token"]
  ]) {
    for (const body of [JSON.stringify([value]), encodeURIComponent(`v=${value}`), JSON.stringify({x: Buffer.from(JSON.stringify([value, "padding"])).toString("base64")})]) {
      session.answered = [{method: "POST", url: "https://discord.com/api/v9/x", body}];
      assert.ok(leaks().some(leak => leak.includes("Operator data in a Discord request: " + name)), `${name} in ${body}`);
    }
    session.answered = [];
    session.frames = [JSON.stringify({op: 3, d: {text: value}})];
    assert.ok(leaks().some(leak => leak.includes("Operator data in a Gateway frame: " + name)), name);
    session.frames = [];
  }
});

test("a deleted message and a Discord credential are still found", async () => {
  const operator = fakeOperator();
  operator.received = [{path: "/v1", headers: {"x-token": account.token}, body: JSON.stringify({content: "Deleted since"})}];
  const session = {answered: [], frames: ['{"op":4,"d":"Deleted since"}']};
  const found = findLeaks({operators: [operator], data: await operatorData(operator), sessions: [session], assets: {requests: []}}).join("\n");
  assert.match(found, /Discord data at intercord\.test: Discord token/);
  assert.match(found, /Gateway frame: message "Deleted since"/);
});

test("a Discord credential on a live connection is found, wherever it is", async () => {
  const operator = fakeOperator();
  const data = await operatorData(operator);
  const clean = {via: "desktop", path: "/v1/channels/sega/live", raw: [["host", "intercord.test"]], messages: ['{"op":"ping"}']};
  const leaks = connection => {
    operator.connections = [{...clean, ...connection}];
    return findLeaks({operators: [operator], data, sessions: [], assets: {requests: []}}).join("\n");
  };
  assert.equal(leaks({}), "");
  assert.match(leaks({raw: [["cookie", "harness=" + account.cookie]]}), /Discord cookie/);
  for (const connection of [
    {raw: [["authorization", account.token]]}, {raw: [["sec-websocket-protocol", "v1, " + account.token]]},
    {path: clean.path + "?token=" + encodeURIComponent(account.token)}, {messages: [JSON.stringify({token: account.token})]}
  ]) assert.match(leaks(connection), /Discord token/);
});

test("member traffic checks allow the account ID and search both OAuth boundaries without printing values", () => {
  const operator = {host: "intercord.test", received: [account.id], connections: []};
  const issuer = {received: []};
  const peer = {answered: [], frames: []};
  const secret = "synthetic-oauth-fixture-secret";
  const audit = () => findLeaks({operators: [operator], data: [["member bearer", "synthetic-member-bearer"]],
    sessions: [peer], assets: {requests: []}, member: {issuer, secrets: [secret]}});
  assert.deepEqual(audit(), []);
  issuer.received.push({raw: [["authorization", account.token]]});
  peer.answered.push({body: Buffer.from("synthetic-member-bearer").toString("base64url")});
  operator.connections.push({messages: [Buffer.from(Buffer.from(secret).toString("base64url")).toString("base64url")]});
  assert.deepEqual(audit(), ["Operator data in a Discord request", "Discord client data at the sign-in service", "OAuth data at the community host"]);
});

test("only uncaught errors from the plugin's bundle count", () => {
  assert.equal(fromPlugin("Error: Plugin broke\n    at x (file:///VencordWeb:1:2)"), true);
  assert.equal(fromPlugin("Error: Sentry successfully disabled\n    at x (file:///VencordWeb:1:2)"), false);
  assert.equal(fromPlugin("Error: Discord broke\n    at x (https://discord.com/assets/web.js:1:2)"), false);
});

test("the trap records and names whoever connects", async () => {
  const reports = [];
  const trap = await openTrap(text => reports.push(text));
  const socket = connect(trap.port, "127.0.0.1").resume();
  socket.write("GET / HTTP/1.1\r\nHost: gateway.example\r\n\r\n");
  await once(socket, "close");
  const packet = createSocket("udp4");
  await new Promise(resolve => packet.send("x", trap.port, "127.0.0.1", resolve));
  for (let wait = 0; wait < 50 && reports.length < 2; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  packet.close();
  await trap.close();
  assert.deepEqual(reports, ["Direct request GET http://gateway.example/", "Direct UDP packet"]);
});

test("the trap reads a TLS request, and names the host if none follows", async () => {
  const reports = [];
  const trap = await openTrap(text => reports.push(text));
  const visit = async request => {
    const socket = tls({port: trap.port, host: "127.0.0.1", servername: "gateway.example", rejectUnauthorized: false}).resume();
    socket.on("error", () => {});
    if (request) socket.write(request);
    else socket.once("secureConnect", () => socket.destroy());
    await once(socket, "close");
  };
  await visit("GET /assets/a.png?x=1 HTTP/1.1\r\nHost: discord.com\r\n\r\n");
  await visit();
  await trap.settled();
  await trap.close();
  assert.deepEqual(reports, ["Direct request GET https://discord.com/assets/a.png?x=1", "Direct connection to gateway.example"]);
  assert.match(trap.fingerprint, /^[A-Za-z0-9+/]{43}=$/);
});

test("only Discord's loading picture may slip out while leaving", () => {
  const picture = "Direct request GET https://discord.com/assets/209a4acf5023c4c3.png";
  assert.ok(expectedWhileLeaving(picture));
  for (const other of [
    "Direct connection to discord.com", picture + "?x=1", picture.replace("GET", "POST"), picture.replace("https", "http"),
    picture.replace("209a", "309a"), picture.replace("discord.com", "discord.com.example"), picture.replace("discord.com", "cdn.discordapp.com")
  ]) assert.ok(!expectedWhileLeaving(other), other);
});

test("the trap tries other ports and keeps the first cause", async t => {
  const taken = createServer().listen(0, "127.0.0.1");
  await once(taken, "listening");
  t.after(() => taken.close());
  const {port} = taken.address();
  const trap = await openTrap(() => {}, [port, port, 0]);
  assert.notEqual(trap.port, port);
  await trap.close();
  await assert.rejects(openTrap(() => {}, [port]), error => /free for both.*EADDRINUSE/.test(error.message) && error.cause.code === "EADDRINUSE");
});

test("a browser without its sandbox is refused", () => {
  requireSandbox(["--headless", "--host-resolver-rules=MAP * 127.0.0.1:1"]);
  for (const flag of ["--no-sandbox", "--disable-setuid-sandbox", "--disable-seccomp-filter-sandbox", "--disable-gpu-sandbox", "--single-process"]) {
    assert.throws(() => requireSandbox(["--headless", flag]), new RegExp(flag));
  }
  assert.throws(() => requireSandbox([]), /cannot be checked/);
  assert.match(launchFailure("FATAL:zygote_host_impl_linux.cc No usable sandbox!"), /never runs Discord's code without it/);
  assert.match(launchFailure("Executable doesn't exist"), /npm run setup/);
});

test("a browser that could listen beyond this machine is refused", () => {
  const off = "--disable-features=";
  requireQuiet(["--headless", off + "A,B", off + "B,WebRtcHideLocalIpsWithMdns,A"]);
  assert.throws(() => requireQuiet([off + "A"]), /lacks WebRtcHideLocalIpsWithMdns/);
  assert.throws(() => requireQuiet([]), /lacks WebRtcHideLocalIpsWithMdns/);
  assert.throws(() => requireQuiet([off + "A,New", off + "A,WebRtcHideLocalIpsWithMdns"]), /lacks New/);
});

test("a gateway that is not ready says how far it got", () => {
  assert.match(gatewayStage(""), /Elixir itself has not started/);
  assert.match(gatewayStage("harness-loading\n"), /loading its modules/);
  assert.match(gatewayStage("harness-loading\nharness-starting\nsome warning\n"), /starting its services[^]*some warning/);
  assert.match(gatewayStage("harness-loading\nharness-starting\nharness-ready\n"), /reported ready/);
});

test("a failure names the part that was not ready", async () => {
  const operator = {
    host: "intercord.test", received: [{via: "browser", method: "GET", path: "/v1/x", status: "no answer"}],
    state: async () => ({text: "its process runs and its port 1 does not answer: timeout", log: "first\nlast gateway line\n"})
  };
  const page = {evaluate: async () => ({vencord: true, plugin: true, pins: 0, text: "Couldn’t open"})};
  const session = {page, loading: new Set(["https://discord.com/assets/slow.js"]), log: ["log: hello", "error: last page line"]};
  const {lines, log} = await diagnose({operators: [operator], sessions: [session]});
  const text = lines.join("\n");
  for (const part of ["port 1 does not answer", "1 files still loading", "slow.js", "plugin started, 0 pins", "Couldn’t open", "GET /v1/x: no answer", "last gateway line", "last page line"]) {
    assert.ok(text.includes(part), part);
  }
  assert.match(log, /first/);
  const hung = await diagnose({operators: [], sessions: [{...session, page: {evaluate: () => new Promise(() => {})}}], patience: 20});
  assert.match(hung.lines.join("\n"), /page does not respond/);
  const early = await diagnose({operators: [], sessions: [{...session, page: undefined}]});
  assert.match(early.lines.join("\n"), /page was never created/);
});

test("base64 is found in a path too, with or without its own slashes", async () => {
  const operator = fakeOperator();
  const data = await operatorData(operator);
  const leaks = url => findLeaks({operators: [operator], data, sessions: [{answered: [{method: "POST", url, body: ""}], frames: []}], assets: {requests: []}});
  const plain = Buffer.from("An older message").toString("base64url");
  // This text has slashes in its base64.
  const slashed = Buffer.from("???>>> An older message ???>>>").toString("base64");
  assert.match(slashed, /\//);
  for (const part of [plain, slashed, encodeURIComponent(slashed)]) {
    assert.ok(leaks(`https://discord.com/api/v9/channels/${part}/typing`).length, part);
  }
  assert.deepEqual(leaks("https://discord.com/api/v9/channels/333333333333333333/typing"), []);
});

test("every guard route has a trace of its own", () => {
  const traces = {
    "a request in the page": "GET https://discord.com/guard/page (fetch)", "a WebSocket in the page": "WebSocket wss://guard-page.example/",
    "a WebSocket in a worker": "Direct request GET https://guard-worker.example/", "a WebSocket to an address in a worker": "Direct request GET https://192.0.2.7:8443/",
    "a request in a shared worker": "Direct request GET https://guard-shared.example/", "WebRTC": "RTCPeerConnection was used",
    "WebTransport": "Direct UDP packet", "a beacon while leaving": "Direct request POST https://discord.com/guard/beacon", "a request just before the end": "GET https://discord.com/guard/late (fetch)"
  };
  const all = [...routes, ...lastRoutes];
  assert.deepEqual(all.map(([name]) => name), Object.keys(traces));
  for (const [name, trace] of all) {
    assert.deepEqual(Object.keys(traces).filter(other => trace.test(traces[other])), [name]);
  }
});

test("a scenario that hangs is stopped", async () => {
  await assert.rejects(withLimit(new Promise(() => {}), 20), /Not finished/);
  await assert.rejects(withLimit(Promise.reject(new Error("own failure")), 1000), /own failure/);
  await withLimit(Promise.resolve(), 1000);
});

test("ending the process early is a failure", () => {
  const code = script => spawnSync(process.execPath, ["--input-type=module", "-e",
    `import {failUnlessFinished} from ${JSON.stringify(new URL("../lib/finish.mjs", import.meta.url))};
    const finish = failUnlessFinished(process); ${script}`]).status;
  assert.equal(code("process.exit(0)"), 1);
  assert.equal(code(""), 1);
  assert.equal(code("finish(false)"), 1);
  assert.equal(code("finish(true)"), 0);
});

test("a build is named after the plugin, Vencord and the build script", async t => {
  const directory = await mkdtemp(join(tmpdir(), "harness-plugin-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await writeFile(join(directory, "index.tsx"), "one");
  const first = buildDirectory(directory);
  assert.equal(buildDirectory(directory), first);
  assert.notEqual(buildDirectory(directory, {commit: "another"}), first);
  assert.notEqual(buildDirectory(directory, {builder: "another"}), first);
  await writeFile(join(directory, "index.tsx"), "two");
  assert.notEqual(buildDirectory(directory), first);
});

test("the Discord build is read from the app page", () => {
  assert.equal(buildNumber(Buffer.from('<script>window.GLOBAL_ENV={"BUILD_NUMBER":"700817","x":1}</script>')), "700817");
});

test("a patch must match one module and apply there", () => {
  const module = (id, ...failures) => ({id, failures});
  assert.deepEqual(driftProblems([{find: "a", modules: [module("1")]}]), []);
  assert.match(driftProblems([{find: "a", modules: []}])[0], /matches no module/);
  assert.match(driftProblems([{find: "a", modules: [module("1", "no effect: x")]}])[0], /module 1, no effect/);
  assert.match(driftProblems([{find: "a", modules: [module("1"), module("2", "no effect: x")]}])[0], /2 modules.*applies in 1 and not in 2/);
});
