// Offline checks of the rules that decide a run. They need no browser, gateway or network.
import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";
import {account} from "../lib/discord.mjs";
import {driftProblems} from "../lib/drift.mjs";
import {findLeaks} from "../lib/leaks.mjs";
import {Assets, classify} from "../lib/network.mjs";
import {loadScenarios, verdict} from "../lib/scenarios.mjs";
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

test("leaks are found in both directions", () => {
  const operator = {host: "intercord.test", token: "guest-token", received: []};
  const session = {answered: [], frames: []};
  const input = {operators: [operator], communities: ["community-1"], sessions: [session], assets: {requests: []}};
  assert.deepEqual(findLeaks(input), []);

  operator.received = [{path: "/v1", headers: {"x-token": account.token}, body: undefined}];
  assert.match(findLeaks(input).join(), /Discord data at intercord\.test: Discord token/);
  operator.received = [{path: "/v1", headers: {}, body: JSON.stringify({content: 'Say "hi" now'})}];
  session.frames = ['{"op":4,"d":"guest-token"}'];
  session.answered = [{method: "POST", url: "https://discord.com/api/v9/science?c=community-1", body: JSON.stringify({text: 'Say "hi" now'})}];
  const found = findLeaks(input).join("\n");
  for (const text of ["operator token", "community ID", 'message "Say']) assert.ok(found.includes(text), text);
});

test("a patch must match one module and apply there", () => {
  const module = (id, ...failures) => ({id, failures});
  assert.deepEqual(driftProblems([{find: "a", modules: [module("1")]}]), []);
  assert.match(driftProblems([{find: "a", modules: []}])[0], /matches no module/);
  assert.match(driftProblems([{find: "a", modules: [module("1", "no effect: x")]}])[0], /module 1, no effect/);
  assert.match(driftProblems([{find: "a", modules: [module("1"), module("2", "no effect: x")]}])[0], /2 modules.*applies in 1 and not in 2/);
});
