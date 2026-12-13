// From the repository root on Linux, run MIX_ENV=prod mix compile, then
// node tools/check-actions.mjs. The check owns its gateway and temporary store.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomBytes} from "node:crypto";
import {on, once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {registerHooks} from "node:module";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";

const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const {port} = probe.address();
probe.close();
await once(probe, "close");

const dir = await mkdtemp(join(tmpdir(), "intercord-actions-"));
const token = randomBytes(32).toString("hex");
const origin = `https://actions-${randomBytes(8).toString("hex")}.test`;
const env = {
  ...process.env, MIX_ENV: "prod", PORT: String(port), INTERCORD_ORIGIN: origin,
  INTERCORD_LAB_PATH: join(dir, "chat.dets"), INTERCORD_LAB_TOKEN: token
};
delete env.INTERCORD_RETRO_ROLES_PATH;
const sockets = new Set();

try {
  const cursors = await withGateway(async () => {
    await checkActions();
    await checkAdapter();
    console.log("Message actions passed (v1 parity, replay, permissions, edits, replies and deletion).");
    return {general: await subscribe("general").next(), nintendo: await subscribe("nintendo").next()};
  });

  // Operator permissions load at startup. Reuse the store and origin so both
  // clients resume against the same community after the operator hides #general.
  env.INTERCORD_RETRO_ROLES_PATH = join(dir, "roles.json");
  await writeFile(env.INTERCORD_RETRO_ROLES_PATH, JSON.stringify({
    permissionOverwrites: {general: [{type: "role", id: "everyone", allow: "0", deny: "1024"}]}
  }));
  await withGateway(() => checkLive(cursors));
  console.log("Live delivery passed (fan-out, heartbeat, resume, epoch reset and revoked access).");
} finally {
  await rm(dir, {recursive: true, force: true});
}

async function withGateway(check) {
  // Mix starts the endpoint before evaluating this expression. Closing stdin
  // also lets the disposable instance exit if the parent goes away.
  const child = spawn("mix", [
    "run", "--no-compile", "--no-deps-check", "-e", 'IO.puts("actions-ready"); IO.read(:line)'
  ], {env, stdio: ["pipe", "pipe", "inherit"]});
  const stopped = new Promise(resolve => child.once("close", resolve));
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    const output = createInterface({input: child.stdout});
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      output.on("line", line => {
        if (line === "actions-ready") resolve();
      });
      output.once("close", () => reject(new Error("Gateway exited before startup")));
    });
    return await check();
  } finally {
    for (const socket of sockets) socket.close();
    sockets.clear();
    child.stdin.end();
    await stopped;
    clearTimeout(timeout);
  }
}

function subscribe(channel, cursor) {
  const query = cursor ? "?" + new URLSearchParams({epoch: cursor.epoch, seq: cursor.seq}) : "";
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/channels/${channel}/live${query}`);
  sockets.add(socket);
  // Install the queue before the upgrade. Replay and ready can arrive together.
  const frames = on(socket, "message", {close: ["close", "error"], signal: AbortSignal.timeout(15_000)});
  return {
    async next() {
      const {value, done} = await frames.next();
      assert.ok(!done, `Unexpected disconnect on #${channel}`);
      return JSON.parse(value[0].data);
    },
    async ping(expected) {
      socket.send(JSON.stringify({op: "ping"}));
      assert.deepEqual(await this.next(), {...expected, op: "pong"});
    },
    async disconnect() {
      const closed = once(socket, "close", {signal: AbortSignal.timeout(5000)});
      socket.close();
      await closed;
      sockets.delete(socket);
    },
    async refused() {
      const signal = AbortSignal.timeout(5000);
      const [event] = await Promise.race([once(socket, "open", {signal}), once(socket, "error", {signal})]);
      assert.equal(event.type, "error", `Unexpected upgrade on #${channel}`);
    }
  };
}

async function checkLive(cursors) {
  for (const frame of Object.values(cursors)) {
    assert.equal(frame.op, "ready");
    assert.ok(typeof frame.epoch === "string" && frame.epoch.length > 0);
    // Each previous check made exactly five changes, including nonce retries
    // which must not increment the sequence a second time.
    assert.equal(frame.seq, 5);
  }
  await request("/v1/channels/general/messages", "GET", undefined, 403);
  await subscribe("general", cursors.general).refused();
  await subscribe("unknown").refused();

  const first = subscribe("nintendo", cursors.nintendo);
  const reset = await first.next();
  assert.equal(reset.op, "reset");
  assert.notEqual(reset.epoch, cursors.nintendo.epoch);
  const cursor = {op: "ready", epoch: reset.epoch, seq: 0};
  assert.deepEqual(await first.next(), cursor);
  let second = subscribe("nintendo");
  assert.deepEqual(await second.next(), cursor);
  const other = subscribe("sega");
  const untouched = await other.next();
  await first.ping(cursor);

  const discovery = await request("/.well-known/communities");
  const metadata = await request("/v1/communities/" + discovery.communities.retro);
  assert.deepEqual(metadata.liveDelivery, {version: 1});
  const guild = await request("/api/v10/guilds/" + metadata.guildSnapshot.id);
  const room = guild.channels.find(channel => channel.intercord_id === "nintendo");
  const v1 = "/v1/channels/nintendo/messages";
  const v10 = `/api/v10/channels/${room.id}/messages`;
  const initial = await request(v10);
  async function changed(kind) {
    const event = {...cursor, op: "event", kind, seq: ++cursor.seq};
    assert.deepEqual(await first.next(), event);
    assert.deepEqual(await second.next(), event);
  }
  for (const path of [v1, v10]) {
    const post = {content: "Round trip", nonce: "live" + cursor.seq};
    if (path === v10) post.enforce_nonce = true;
    const row = await request(path, "POST", post);
    await changed("create");
    assert.deepEqual(await request(path, "POST", post), row);
    const target = path + "/" + row.id;
    await request(target, "PATCH", {content: "Edited"});
    await changed("update");
    assert.equal((await request(v10))[0].content, "Edited");

    await second.disconnect();
    await request(target, "DELETE", undefined, path === v10 ? 204 : 200);
    second = subscribe("nintendo", cursor);
    await changed("delete");
    assert.deepEqual(await second.next(), cursor);
    assert.deepEqual(await request(v10), initial);
    await second.ping(cursor);
  }
  // The other channel receives neither a frame nor a sequence increment.
  await other.ping(untouched);
}

async function checkAdapter() {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
  });
  const {createChat} = await import("../apps/vencord/plugin/chat.ts");
  hooks.deregister();
  const host = new URL(origin).hostname;
  const address = host + "/retro";
  const chat = createChat(() => ({
    canSend: true,
    request(destination, path, limit, write) {
      assert.equal(destination, host);
      if (write) assert.ok(path.startsWith("/api/v10/channels/"));
      return request(path, write?.method, write?.body, write?.method === "DELETE" ? 204 : 200);
    }
  }));
  const guild = await chat.community(address);
  const args = [address, origin, guild.id, "nintendo"];
  const before = await chat.history(...args);
  const parent = await chat.send(...args, "Adapter test", "send1");
  assert.deepEqual(await chat.send(...args, "Adapter test", "send1"), parent);
  const updated = await chat.edit(...args, parent.id, "edited", parent.discordId);
  const reply = await chat.send(...args, "reply", "send2", parent.id, parent.discordId);
  assert.deepEqual(await chat.history(...args), [...before, updated, reply]);
  await chat.remove(...args, parent.id, parent.discordId);
  assert.deepEqual(await chat.history(...args), [...before, {...reply, parentDeleted: true}]);
  await chat.remove(...args, reply.id, reply.discordId);
  assert.deepEqual(await chat.history(...args), before);
}

async function request(path, method = "GET", body, status = 200, signed = method !== "GET") {
  const headers = {};
  if (signed) headers.authorization = "Bearer " + token;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, body: JSON.stringify(body), headers, redirect: "error", signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
  if (status === 204) return assert.equal(await response.text(), "");
  return response.json();
}

async function checkActions() {
  const discovery = await request("/.well-known/communities");
  assert.equal(discovery.origin, origin);
  const community = await request("/v1/communities/" + discovery.communities.retro);
  assert.deepEqual(community.messageActions, {version: 1});
  const guild = await request("/api/v10/guilds/" + community.guildSnapshot.id);
  const channel = name => guild.channels.find(c => c.intercord_id === name).id;
  const messages = name => `/api/v10/channels/${channel(name)}/messages`;
  const path = messages("general");
  const legacy = "/v1/channels/general/messages";
  const initial = await request(path);
  const initialLegacy = await request(legacy);
  const fixture = path + "/" + initial[0].id;
  const post = {content: "New high score! 🎮", nonce: "parent", enforce_nonce: true};
  const edit = {content: "Updated high score"};
  await request(path, "POST", post, 401, false);
  await request(messages("announcements"), "POST", post, 403);
  await request(fixture, "PATCH", edit, 403);
  await request(fixture, "DELETE", undefined, 403);

  const parent = await request(path, "POST", post);
  assert.equal(parent.channel_id, channel("general"));
  assert.equal(parent.author.username, "guest");
  assert.equal(parent.content, post.content);
  assert.deepEqual(await request(path, "POST", post), parent);
  await request(path, "POST", {...post, ...edit}, 409);
  const original = await request(legacy, "POST", {content: post.content, nonce: post.nonce});
  assert.equal(original.id, parent.intercord_id);
  assert.equal(original.createdAt, parent.timestamp);
  assert.deepEqual(await request(path), [parent, ...initial]);

  const target = path + "/" + parent.id;
  const edited = await request(target, "PATCH", edit);
  assert.equal(edited.id, parent.id);
  assert.equal(edited.content, edit.content);
  assert.ok(edited.edited_timestamp);
  assert.deepEqual(await request(path, "POST", post), edited);
  const replyBody = {
    content: "Congratulations!", nonce: "reply", enforce_nonce: true,
    message_reference: {channel_id: parent.channel_id, message_id: parent.id}
  };
  const reply = await request(path, "POST", replyBody);
  assert.equal(reply.type, 19);
  assert.equal(reply.message_reference.message_id, parent.id);
  assert.equal(reply.message_reference.intercord_id, original.id);
  assert.deepEqual(await request(path), [reply, edited, ...initial]);
  const [updated, response] = (await request(legacy)).slice(-2);
  assert.equal(updated.editedAt, edited.edited_timestamp);
  assert.equal(updated.content, edit.content);
  assert.equal(response.id, reply.intercord_id);
  assert.equal(response.replyTo, original.id);

  await request(target, "DELETE", undefined, 204);
  await request(path, "POST", post, 410);
  const orphan = {...reply, referenced_message: null};
  assert.deepEqual(await request(path), [orphan, ...initial]);
  assert.deepEqual(await request(path, "POST", replyBody), orphan);
  await request(path + "/" + reply.id, "DELETE", undefined, 204);
  assert.deepEqual(await request(path), initial);
  assert.deepEqual(await request(legacy), initialLegacy);
}
