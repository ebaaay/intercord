// Offline checks of the rules that decide a run. They need no browser, gateway or network.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {connect} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";
import {buildDirectory} from "../lib/config.mjs";
import {account} from "../lib/discord.mjs";
import {driftProblems} from "../lib/drift.mjs";
import {findLeaks, operatorData} from "../lib/leaks.mjs";
import {Assets, buildNumber, classify} from "../lib/network.mjs";
import {loadScenarios, verdict, withLimit} from "../lib/scenarios.mjs";
import {fromPlugin} from "../lib/session.mjs";
import {openTrap} from "../lib/trap.mjs";
import {required} from "../scenarios/index.mjs";

test("only the app document and plain asset GETs may reach Discord", () => {
  assert.equal(classify("GET", "https://discord.com/assets/web.0123456789abcdef.js", "script"), "asset");
  assert.equal(classify("GET", "https://discord.com/channels/@me", "document"), "document");
  assert.equal(classify("GET", "https://discord.com/api/v9/users/@me", "xhr"), "local");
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
  const loaded = await loadScenarios(new URL("../scenarios/", import.meta.url), required);
  assert.deepEqual(loaded.map(({name}) => name), required);

  const directory = await mkdtemp(join(tmpdir(), "harness-scenarios-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const url = pathToFileURL(directory + "/");
  await writeFile(join(directory, "one.mjs"), 'export const title = "One"; export function run() {}');
  await writeFile(join(directory, "empty.mjs"), "");
  await assert.rejects(loadScenarios(url, ["one"]), /empty is not in/);
  await assert.rejects(loadScenarios(url, ["one", "empty", "gone"]), /gone has no file/);
  await assert.rejects(loadScenarios(url, ["one", "empty"]), /empty must export/);
  await assert.rejects(loadScenarios(url, ["one", "empty", "one"]), /listed twice/);
});

const role = {id: "71", name: "Owner"};
function fakeOperator() {
  const guild = {
    id: "70", name: "Retro Games", roles: [role], members: [{user: {id: "72", username: "ren_id", global_name: "Ren"}}],
    channels: [{id: "73", type: 4, name: "Platforms", topic: null}, {id: "74", type: 0, name: "sega", intercord_id: "sega_id", topic: "Dreamcast and older"}]
  };
  const history = {74: [{id: "76", intercord_id: "sega-2", content: 'He said "hi" now'}, {id: "75", intercord_id: "sega-1", content: "An older message"}]};
  return {host: "intercord.test", token: "guest-token", received: [], community: async () => "community-1", guild: async () => guild, history: async id => history[id]};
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

test("only uncaught errors from the plugin's bundle count", () => {
  assert.equal(fromPlugin("Error: Plugin broke\n    at x (file:///VencordWeb:1:2)"), true);
  assert.equal(fromPlugin("Error: Sentry successfully disabled\n    at x (file:///VencordWeb:1:2)"), false);
  assert.equal(fromPlugin("Error: Discord broke\n    at x (https://discord.com/assets/web.js:1:2)"), false);
});

test("the trap records and names whoever connects", async () => {
  const reports = [];
  const trap = await openTrap(text => reports.push(text));
  const socket = connect(trap.port, "127.0.0.1");
  socket.write("GET / HTTP/1.1\r\nHost: gateway.example\r\n\r\n");
  await once(socket, "close");
  const packet = createSocket("udp4");
  await new Promise(resolve => packet.send("x", trap.port, "127.0.0.1", resolve));
  for (let wait = 0; wait < 50 && reports.length < 2; wait++) await new Promise(resolve => setTimeout(resolve, 20));
  packet.close();
  await trap.close();
  assert.deepEqual(reports, ["Direct connection to gateway.example", "Direct UDP packet"]);
});

test("a scenario that hangs is stopped", async () => {
  await assert.rejects(withLimit(new Promise(() => {}), 20), /did not finish/);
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
