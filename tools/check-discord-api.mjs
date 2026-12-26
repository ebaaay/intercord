// Compares the lab gateway's Discord-shaped API with its v1 API on the same data.
// From the repository root on Linux, run MIX_ENV=prod mix compile, then
// node tools/check-discord-api.mjs [<clean Serein checkout> [--fetch]]
// With a checkout, Serein also decodes every page and both guild snapshots.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {freePort, withGateway} from "./lab-gateway.mjs";

const [checkout, ...options] = process.argv.slice(2);
const token = randomBytes(32).toString("hex");
const dir = await mkdtemp(join(tmpdir(), "intercord-discord-api-"));
const saved = [];
const v1 = id => `/v1/channels/${id}/messages`;
const v10 = id => `/api/v10/channels/${id}/messages`;
const byPosition = (a, b) => b.position - a.position;

// What the operator configures for the second start. #sega stays visible in
// Discord's sense but without its history, the whole Workshop category is hidden
// and "Night shift" has neither a color nor a heading of its own.
const operator = {
  roles: [
    {id: "archivist", name: "Archivist", position: 9, color: "#E91E63", hoist: true, permissions: "0"},
    {id: "night", name: "Night shift", position: 7, color: null, hoist: false, permissions: "0"}
  ],
  assignments: {kit: ["night", "member"], ren: ["member", "archivist"], leo: []},
  permissionOverwrites: {
    sega: [{type: "role", id: "everyone", allow: "0", deny: "65536"}],
    hardware: [{type: "role", id: "everyone", allow: "0", deny: "1024"}],
    collections: [{type: "role", id: "everyone", allow: "0", deny: "1024"}],
    arcade: [
      {type: "role", id: "member", allow: "0", deny: "2048"},
      {type: "member", id: "guest", allow: "0", deny: "2048"}
    ]
  }
};
const hidden = ["sega", "hardware", "collections"];

try {
  const one = await host("one");
  const two = await host("two");
  const before = await withGateway(one.env, () => withGateway(two.env, async () => {
    const view = await compare(one);
    await populate(one, view);
    const changed = await compare(one, "before");
    await checkRefusals(one, changed);
    await checkIsolation(changed, two);
    return changed;
  }));

  one.env.INTERCORD_RETRO_ROLES_PATH = join(one.dir, "roles.json");
  await writeFile(one.env.INTERCORD_RETRO_ROLES_PATH, JSON.stringify(operator));
  await withGateway(one.env, async () => checkOperator(one, before, await compare(one, "after")));

  if (checkout) {
    const serein = fileURLToPath(new URL("./check-serein.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [serein, checkout, ...saved, ...options], {stdio: "inherit"});
    assert.equal(result.status, 0, "Serein did not build, or could not decode the gateway's answers");
  } else {
    console.log("Serein was not checked. Pass a clean checkout to include it.");
  }
} finally {
  await rm(dir, {recursive: true, force: true});
}

async function host(name) {
  const home = join(dir, name);
  await mkdir(home);
  const port = await freePort();
  const env = {
    ...process.env, MIX_ENV: "prod", PORT: String(port), INTERCORD_ORIGIN: `https://${name}-${randomBytes(8).toString("hex")}.test`,
    INTERCORD_LAB_PATH: join(home, "chat.dets"), INTERCORD_LAB_TOKEN: token
  };
  delete env.INTERCORD_RETRO_ROLES_PATH;
  return {dir: home, env, url: `http://127.0.0.1:${port}`};
}

async function request({url}, path, status = 200, method = "GET", body) {
  const headers = {};
  if (method !== "GET") headers.authorization = "Bearer " + token;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(url + path, {
    method, headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
  return status === 204 ? undefined : response.json();
}

// Reads everything both ways and returns it, once both agree.
async function compare(target, save) {
  const {communities} = await request(target, "/.well-known/communities");
  const {guildSnapshot} = await request(target, "/v1/communities/" + communities.retro);
  const directory = await request(target, `/v1/communities/${communities.retro}/channels`);
  const guild = await request(target, "/api/v10/guilds/" + guildSnapshot.id);
  assert.deepEqual(fromGuild(guild), directory);
  if (save) await keep(`${save}-guild`, guild);

  const users = new Map(directory.members.map(member => [member.discordId, member]));
  const history = {};
  for (const channel of directory.channels) {
    const rows = await request(target, v1(channel.id));
    const page = await request(target, v10(channel.discordId));
    const ids = new Set(rows.map(row => row.id));
    assert.deepEqual(page.map(row => fromMessage(row, channel, users, ids)).reverse(), rows, "#" + channel.id);

    // Walking back in small steps must give the same page.
    const walked = [];
    for (let step = 0, last = ""; step < 60; step++) {
      const part = await request(target, `${v10(channel.discordId)}?limit=4${last && "&before=" + last}`);
      if (!part.length) break;
      walked.push(...part);
      last = part.at(-1).id;
    }
    assert.deepEqual(walked, page, `#${channel.id} read in steps`);
    if (save) await keep(`${save}-${channel.id}`, page);
    history[channel.id] = page;
  }
  return {directory, guild, history};
}

async function keep(name, value) {
  const file = join(dir, name + ".json");
  await writeFile(file, JSON.stringify(value));
  saved.push(file);
}

function fromMessage(row, channel, users, ids) {
  assert.equal(row.channel_id, channel.discordId);
  const author = users.get(row.author.id);
  assert.equal(row.author.username, author.id);
  assert.equal(row.author.global_name, author.name);
  const message = {id: row.intercord_id, authorId: author.id, content: row.content, createdAt: row.timestamp};
  if (row.edited_timestamp) message.editedAt = row.edited_timestamp;
  if (row.type === 19) {
    assert.equal(row.message_reference.channel_id, channel.discordId);
    message.replyTo = row.message_reference.intercord_id;
    // v1 only drops a deleted parent. No channel here is longer than its window.
    assert.equal(row.referenced_message === null, !ids.has(message.replyTo));
  }
  return message;
}

// Rebuilds the v1 directory. Headings and name colors come from Discord's own
// rule: the highest assigned role that is hoisted, or that has a color.
function fromGuild(guild) {
  const roles = new Map(guild.roles.map(role => [role.id, role]));
  const users = new Map(guild.members.map(member => [member.user.id, member.user.username]));
  const local = id => roles.get(id).intercord_id;
  const categories = new Map(guild.channels.filter(row => row.type === 4).map(row => [row.id, row.name]));
  for (const role of guild.roles) {
    assert.equal(role.color, role.intercord_color ? parseInt(role.intercord_color.slice(1), 16) : 0);
  }
  return {
    ownerId: users.get(guild.owner_id),
    roles: guild.roles.map(role => ({
      id: role.intercord_id, name: role.name, position: role.position, hoist: role.hoist,
      color: role.intercord_color, permissions: role.permissions
    })),
    members: guild.members.map(({user, roles: assigned}) => {
      const ordered = assigned.map(id => roles.get(id)).sort(byPosition);
      return {
        id: user.username, name: user.global_name, discordId: user.id, roleIds: assigned.map(local),
        role: ordered.find(role => role.hoist)?.name ?? "Members",
        color: ordered.find(role => role.color)?.intercord_color ?? "#C0C5CE"
      };
    }),
    channels: guild.channels.toSorted((a, b) => a.position - b.position).filter(row => row.type !== 4).map(row => ({
      id: row.intercord_id, name: row.name, discordId: row.id, topic: row.topic,
      category: categories.get(row.parent_id), type: row.type === 5 ? "announcement" : "text",
      publicPermissions: row.intercord_public_permissions, guestPermissions: row.intercord_guest_permissions,
      latestMessageId: row.intercord_latest_message_id,
      permissionOverwrites: row.permission_overwrites.map(entry => ({
        ...entry, type: entry.type ? "member" : "role", id: entry.type ? users.get(entry.id) : local(entry.id)
      }))
    }))
  };
}

// Leaves #general with an edit, a reply and a reply to a deleted message, half
// of them written through each API. The lab accepts ten posts in ten seconds.
async function populate(target, {directory, history}) {
  const general = v10(directory.channels.find(channel => channel.id === "general").discordId);
  const post = (content, parent) => request(target, general, 200, "POST", {
    content, nonce: content, enforce_nonce: true, ...parent && {message_reference: {channel_id: parent.channel_id, message_id: parent.id}}
  });
  const parent = await post("parent");
  await post("reply", parent);
  await request(target, `${general}/${parent.id}`, 200, "PATCH", {content: "parent, edited 🎮"});
  await post("reply-to-an-older-message", history.general.at(-1));
  const lost = await request(target, v1("general"), 200, "POST", {content: "lost", nonce: "lost"});
  const orphan = await request(target, v1("general"), 200, "POST", {content: "orphan", nonce: "orphan", replyTo: lost.id});
  await request(target, `${v1("general")}/${orphan.id}`, 200, "PATCH", {content: "orphan, edited"});
  await request(target, `${v1("general")}/${lost.id}`, 200, "DELETE");

  const rows = (await request(target, general)).slice(0, 4);
  assert.deepEqual(rows.map(row => [row.content, row.type, Boolean(row.edited_timestamp), row.referenced_message === null]), [
    ["orphan, edited", 19, true, true],
    ["reply-to-an-older-message", 19, false, false],
    ["reply", 19, false, false],
    ["parent, edited 🎮", 0, true, false]
  ]);
}

async function checkRefusals(target, {directory}) {
  await request(target, v1("unknown"), 404);
  for (const id of ["unknown", "general", "1", directory.ownerId]) await request(target, v10(id), 404);
  await request(target, "/api/v10/guilds/1", 404);
  for (const query of ["limit=0", "limit=51", "limit=5&limit=5", "before=0", "before=x", "after=1", "around=1", "limit="]) {
    await request(target, `${v10(directory.channels[0].discordId)}?${query}`, 400);
  }
  console.log(`Both APIs agree on ${directory.channels.length} channels and refuse the same unknown ones.`);
}

// The second host runs the same community with the same local names.
async function checkIsolation(first, target) {
  const second = await compare(target);
  const names = ({directory}) => ["roles", "members", "channels"].flatMap(key => directory[key].map(row => key + row.id));
  assert.deepEqual(names(second), names(first));
  const ids = ({guild}) => [guild, ...guild.roles, ...guild.channels, ...guild.members.map(row => row.user)].map(row => row.id);
  const foreign = new Set(ids(first));
  assert.deepEqual(ids(second).filter(id => foreign.has(id)), []);

  await request(target, "/api/v10/guilds/" + first.guild.id, 404);
  for (const channel of first.directory.channels) await request(target, v10(channel.discordId), 404);
  // Nothing written on the first host shows up here.
  assert.equal(second.history.general.length, 15);
  assert.equal(first.history.general.length, 19);
  console.log("Two hosts with the same local IDs share no Discord ID, channel or message.");
}

async function checkOperator(target, before, after) {
  const {directory, guild, history} = after;
  for (const name of hidden) {
    const channel = before.directory.channels.find(row => row.id === name);
    await request(target, v1(name), 403);
    await request(target, v10(channel.discordId), 403);
    assert.ok(!JSON.stringify([directory, guild]).includes(channel.discordId), `#${name} is still listed`);
  }
  assert.deepEqual(guild.channels.filter(row => row.type === 4).map(row => row.name), ["Start here", "Community", "Platforms"]);
  assert.deepEqual(directory.channels.map(row => row.id), before.directory.channels.map(row => row.id).filter(id => !hidden.includes(id)));

  assert.deepEqual(guild.roles.map(role => role.name), ["Archivist", "Night shift", "Owner", "Moderator", "Member", "Guest", "@everyone"]);
  const seen = Object.fromEntries(directory.members.map(row => [row.id, [row.role, row.color]]));
  assert.deepEqual(seen.ren, ["Archivist", "#E91E63"]);
  assert.deepEqual(seen.kit, ["Member", "#9DA9FF"]);
  assert.deepEqual(seen.leo, ["Members", "#C0C5CE"]);
  assert.deepEqual(seen.mina, ["Owner", "#F6B15E"]);

  const arcade = guild.channels.find(row => row.intercord_id === "arcade");
  await request(target, v10(arcade.id), 403, "POST", {content: "no", nonce: "no", enforce_nonce: true});
  // The same IDs and messages survive the restart.
  assert.deepEqual(history.general, before.history.general);
  console.log("The operator's roles, colors, headings and hidden channels are the same in both APIs.");
}
