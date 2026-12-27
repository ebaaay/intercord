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
  // The plugin sends its first heartbeat 15 seconds after it gets ready, so this shows that the handshake and ready
  // reached the client. The gateway's ready shows only that the harness reached the gateway.
  await client.eventually(() => operator.connections.some(({via, messages}) => via === "desktop" && messages.includes('{"op":"ping"}')), true,
    "The live connection must open", 40_000);

  const requests = operator.received.filter(({via}) => via === "desktop");
  assert.ok(requests.length >= 4 && requests.some(({method}) => method === "POST"), "Operator traffic must be recorded");
  // As they came, so a second header of the same name counts too. Node adds host and connection, and the length of a body.
  const names = raw => raw.map(([name]) => name).sort();
  for (const {method, path, raw, body} of requests) {
    const expected = ["accept", "connection", "host", ...method === "GET" ? [] : ["authorization"], ...body ? ["content-length", "content-type"] : []].sort();
    assert.deepEqual(names(raw), expected, `${method} ${path} carried other headers`);
    const sent = Object.fromEntries(raw);
    assert.equal(sent.host, operator.host);
    if (method !== "GET") assert.equal(sent.authorization, "Bearer " + operator.token);
  }
  // The live connection has no credential at all. A subprotocol would be a header of its own.
  const live = operator.connections.filter(({via}) => via === "desktop");
  assert.ok(live.length, "The live connection must be recorded");
  for (const {path, raw, messages} of live) {
    assert.match(path, LIVE_PATH);
    assert.deepEqual(names(raw), ["connection", "host", "sec-websocket-key", "sec-websocket-version", "upgrade"], "The live connection carried other headers");
    assert.equal(Object.fromEntries(raw).host, operator.host);
    // Nothing but the plugin's own heartbeat.
    assert.deepEqual(messages.filter(message => message !== '{"op":"ping"}'), [], "The live connection carried other messages");
  }
  // Discord's side is recorded too, so an empty result of the search for leaks means something.
  assert.ok(session.frames.some(frame => frame.includes(account.token)), "Gateway traffic must be recorded");
  assert.ok(session.answered.some(({headers}) => headers.authorization === account.token), "REST traffic must be recorded");
  assert.ok(session.answered.some(({headers}) => headers.cookie?.includes(account.cookie)), "Discord's cookie must be in use");
}
