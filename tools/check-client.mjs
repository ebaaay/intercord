// Reads the repository's real sample gateway with the client library.
// From the repository root on Linux: node tools/check-client.mjs. It takes about
// half a minute, because the lab accepts ten posts in ten seconds and the check
// needs more than one page.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {connect, RefusedError} from "../packages/client/client.ts";
import {compileGateway, freePort, withGateway} from "./lab-gateway.mjs";

compileGateway();
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const dir = await mkdtemp(join(tmpdir(), "intercord-client-"));
const token = randomBytes(32).toString("hex");
const env = {
  ...process.env, MIX_ENV: "prod", PORT: String(port), INTERCORD_ORIGIN: `https://client-${randomBytes(8).toString("hex")}.test`,
  INTERCORD_LAB_PATH: join(dir, "chat.dets"), INTERCORD_LAB_TOKEN: token
};
delete env.INTERCORD_RETRO_ROLES_PATH;

// What the library asks for. The check's own requests use the original function.
const {fetch} = globalThis;
const asked = [];
globalThis.fetch = (address, options) => {
  asked.push(address.slice(url.length));
  return fetch(address, options);
};

try {
  const general = await withGateway(env, async () => {
    const {communities} = await request("/.well-known/communities");
    const directory = await request(`/v1/communities/${communities.retro}/channels`);
    const host = await connect(url);
    assert.deepEqual(host.communities, [{id: communities.retro, slugs: ["retro"], isDefault: true}]);
    const community = await host.community();
    assert.deepEqual([community.id, community.name], [communities.retro, "Retro Games"]);
    const channels = await community.channels();
    assert.deepEqual(
      channels.map(({id, discordId, name, type, category, topic}) => ({id, discordId, name, type, category, topic})),
      directory.channels.map(({id, discordId, name, type, category, topic}) => ({id, discordId, name, type, category, topic}))
    );
    assert.equal(channels.length, 12);

    const names = new Map(directory.members.map(member => [member.id, member.name]));
    for (const channel of channels) {
      const rows = await request(`/v1/channels/${channel.id}/messages`);
      assert.ok(rows.length);
      compare(await collect(channel), rows, names);
    }
    const room = channels.find(channel => channel.id === "general");
    await checkPages(room, names);
    return room;
  });

  // The operator hides #general while a program still holds it.
  env.INTERCORD_RETRO_ROLES_PATH = join(dir, "roles.json");
  await writeFile(env.INTERCORD_RETRO_ROLES_PATH, JSON.stringify({
    permissionOverwrites: {general: [{type: "role", id: "everyone", allow: "0", deny: "1024"}]}
  }));
  await withGateway(env, async () => {
    asked.length = 0;
    await assert.rejects(collect(general), error => error instanceof RefusedError && error.status === 403);
    assert.deepEqual(asked, [`/api/v10/channels/${general.discordId}/messages?limit=50`]);
    const channels = await (await (await connect(url)).community()).channels();
    assert.equal(channels.length, 11);
    assert.ok(!channels.some(channel => channel.id === "general"));
  });
  console.log("The client library read 12 channels, 51 messages over two pages, a reply to a deleted message, and a refusal without a fallback.");
} finally {
  await rm(dir, {recursive: true, force: true});
}

async function request(path, method = "GET", body) {
  const headers = method === "GET" ? {} : {authorization: "Bearer " + token, "content-type": "application/json"};
  for (let tries = 0; ; tries++) {
    const response = await fetch(url + path, {method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000)});
    if (response.status === 429 && tries < 20) {
      await response.body.cancel();
      await sleep(1000);
      continue;
    }
    assert.equal(response.status, 200, `${method} ${path}`);
    return response.json();
  }
}

async function collect(channel) {
  const messages = [];
  for await (const message of channel.messages()) messages.push(message);
  return messages;
}

// v1 has the same messages, oldest first, and does not say that a parent is gone.
function compare(messages, rows, names) {
  assert.deepEqual(messages.map(({discordId, replyToDeleted, ...message}) => {
    assert.match(discordId, /^[1-9][0-9]{0,19}$/);
    assert.ok(replyToDeleted === undefined || message.replyTo);
    return message;
  }), rows.map(({authorId, ...row}) => ({...row, author: {id: authorId, name: names.get(authorId)}})).reverse());
}

async function checkPages(channel, names) {
  const path = `/v1/channels/${channel.id}/messages`;
  const rows = await request(path);
  assert.equal(rows.length, 15);
  for (let number = 1; number <= 37; number++) {
    rows.push(await request(path, "POST", {content: "post " + number, nonce: "post-" + number, ...number === 2 && {replyTo: rows[15].id}}));
  }
  rows[17] = await request(`${path}/${rows[17].id}`, "PATCH", {content: "edited 🎮"});
  const [parent] = rows.splice(15, 1);
  await request(`${path}/${parent.id}`, "DELETE");

  asked.length = 0;
  const messages = await collect(channel);
  compare(messages, rows, names);
  assert.equal(messages.length, 51);
  assert.ok(messages.some(message => message.editedAt && message.content === "edited 🎮"));
  assert.deepEqual(messages.filter(message => message.replyTo).map(message => [message.content, message.replyTo, message.replyToDeleted]), [
    ["post 2", parent.id, true]
  ]);
  const base = `/api/v10/channels/${channel.discordId}/messages?limit=50`;
  assert.deepEqual(asked, [base, `${base}&before=${messages[49].discordId}`, `${base}&before=${messages[50].discordId}`]);
}
