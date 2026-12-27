/* global window -- evaluated in the page */
import assert from "node:assert/strict";
import {account} from "../lib/discord.mjs";

// After a lost connection the plugin names the last change it saw.
const LIVE_PATH = /^\/v1\/channels\/[\w-]+\/live(?:\?epoch=[\w-]{1,128}&seq=\d+)?$/;

export const title = "The plugin's own native code carries every request, without anything from Discord";
export async function run({client, session, operators: [operator]}) {
  await client.discordChannel();
  // Vesktop's preload and the plugin's helpers from its main process, not a stand-in.
  assert.deepEqual(await client.page.evaluate(() => [typeof window.VesktopNative, typeof window.VencordNative.pluginHelpers.Intercord.history]), ["object", "function"]);
  await client.open();
  await client.write("Private to the operator");
  await client.row("Private to the operator").waitFor();
  await client.eventually(() => operator.events.some(({op}) => op === "ready"), true, "The live connection must open");

  const requests = operator.received.filter(({via}) => via === "desktop");
  assert.ok(requests.length >= 4 && requests.some(({method}) => method === "POST"), "Operator traffic must be recorded");
  for (const {method, path, headers} of requests) {
    const allowed = ["accept", ...method === "GET" ? [] : ["authorization", "content-type"]];
    assert.deepEqual(Object.keys(headers).filter(name => !allowed.includes(name)), [], `${method} ${path} carried more headers`);
    if (method !== "GET") assert.equal(headers.authorization, "Bearer " + operator.token);
  }
  // The live connection has no credential at all. A subprotocol would be a header of its own.
  const live = operator.connections.filter(({via}) => via === "desktop");
  assert.ok(live.length, "The live connection must be recorded");
  for (const {path, headers} of live) {
    assert.match(path, LIVE_PATH);
    assert.deepEqual(Object.keys(headers).sort(), ["connection", "host", "sec-websocket-key", "sec-websocket-version", "upgrade"], "The live connection carried other headers");
    assert.equal(headers.host, operator.host);
  }
  // Discord's side is recorded too, so an empty result of the search for leaks means something.
  assert.ok(session.frames.some(frame => frame.includes(account.token)), "Gateway traffic must be recorded");
  assert.ok(session.answered.some(({headers}) => headers.authorization === account.token), "REST traffic must be recorded");
  assert.ok(session.answered.some(({headers}) => headers.cookie?.includes(account.cookie)), "Discord's cookie must be in use");
}
