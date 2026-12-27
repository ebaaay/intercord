// Compares the lab gateway's Discord-shaped API with its v1 API on the same data.
// From the repository root on Linux, run MIX_ENV=prod mix compile, then
// node tools/check-discord-api.mjs <clean Serein checkout> [--fetch]
// Serein decodes every page and both guild snapshots. --without-serein, in place
// of the checkout, leaves that out. Such a run does not prove the whole check.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {freePort, withGateway} from "./lab-gateway.mjs";

const [checkout, ...options] = process.argv.slice(2);
if (!checkout || checkout.startsWith("--") && checkout !== "--without-serein" || options.some(option => option !== "--fetch")) {
  throw new Error("Usage: node tools/check-discord-api.mjs <Serein checkout> [--fetch], or --without-serein");
}
const token = randomBytes(32).toString("hex");
const dir = await mkdtemp(join(tmpdir(), "intercord-discord-api-"));
const saved = [];
const v1 = id => `/v1/channels/${id}/messages`;
const v10 = id => `/api/v10/channels/${id}/messages`;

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
// The sample's channels and messages. A loss in both APIs would otherwise look like agreement.
const sample = {
  announcements: 3, introductions: 5, general: 15, "game-of-the-month": 4, "high-scores": 3, nintendo: 3,
  sega: 3, playstation: 3, arcade: 3, "retro-pc": 3, hardware: 3, collections: 3
};

try {
  const one = await host("one");
  const two = await host("two");
  const before = await withGateway(one.env, () => withGateway(two.env, async () => {
    const lost = await populate(one, await compare(one, {expected: sample}));
    const changed = await compare(one, {expected: {...sample, general: 19}, lost, save: "before"});
    await checkRefusals(one, changed);
    await checkIsolation(changed, two);
    return changed;
  }));

  one.env.INTERCORD_RETRO_ROLES_PATH = join(one.dir, "roles.json");
  await writeFile(one.env.INTERCORD_RETRO_ROLES_PATH, JSON.stringify(operator));
  await withGateway(one.env, async () => {
    const left = Object.entries({...sample, general: 19}).filter(([name]) => !hidden.includes(name));
    const lost = before.history.general[0].message_reference.message_id;
    await checkOperator(one, before, await compare(one, {expected: Object.fromEntries(left), lost, save: "after"}));
  });

  if (checkout === "--without-serein") {
    console.log("NOT COMPLETE: Serein was left out.");
  } else {
    const serein = fileURLToPath(new URL("./check-serein.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [serein, checkout, ...saved, ...options], {stdio: "inherit"});
    assert.equal(result.status, 0, "Serein did not build, or could not decode the gateway's answers");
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
// lost is the Discord ID that the deleted message had.
async function compare(target, {expected, lost, save}) {
  const {communities} = await request(target, "/.well-known/communities");
  const {guildSnapshot, name} = await request(target, "/v1/communities/" + communities.retro);
  const directory = await request(target, `/v1/communities/${communities.retro}/channels`);
  const guild = await request(target, "/api/v10/guilds/" + guildSnapshot.id);
  const checkGuild = answer => assert.deepEqual(answer, toGuild(directory, {...guildSnapshot, community: communities.retro, name, answer}));
  checkGuild(guild);
  assert.deepEqual(directory.channels.map(channel => channel.id), Object.keys(expected));
  if (save) {
    everyFieldCounts(guild, checkGuild);
    await keep(`${save}-guild`, guild);
  }

  const users = new Map(directory.members.map(member => [member.id, toUser(member)]));
  const history = {};
  for (const channel of directory.channels) {
    const rows = await request(target, v1(channel.id));
    const page = await request(target, v10(channel.discordId));
    assert.equal(rows.length, expected[channel.id], `#${channel.id} has another number of messages`);
    assert.ok(page.every((row, index) => !index || BigInt(row.id) < BigInt(page[index - 1].id)), `#${channel.id} is out of order`);
    const checkPage = answer => {
      const ids = new Map(answer.map(row => [row.intercord_id, row.id]));
      assert.deepEqual(answer, rows.map(row => toMessage(row, channel, users, ids, lost)).reverse(), "#" + channel.id);
    };
    checkPage(page);
    // #general has every kind of message.
    if (save === "before" && channel.id === "general") everyFieldCounts(page, checkPage);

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

// Proves that the comparison leaves nothing out: it must fail when any single
// value of a real answer is changed or removed, or when an object has one more.
function everyFieldCounts(answer, check) {
  const text = JSON.stringify(answer);
  let tried = 0;
  const attempt = (path, change) => {
    const copy = JSON.parse(text);
    change(path.slice(0, -1).reduce((node, key) => node[key], copy), path.at(-1));
    tried++;
    try {
      check(copy);
    } catch {
      return;
    }
    throw new Error("Nobody would notice a change of " + path.join("."));
  };
  const other = value => typeof value === "boolean" ? !value : typeof value === "number" ? value + 1 : typeof value === "string" ? value + "9" : "9";
  (function visit(value, path) {
    if (path.length) attempt(path, (node, key) => { Array.isArray(node) ? node.splice(key, 1) : delete node[key]; });
    if (value === null || typeof value !== "object") return attempt(path, (node, key) => { node[key] = other(value); });
    attempt([...path, "more"], (node, key) => { Array.isArray(node) ? node.push("9") : node[key] = "9"; });
    for (const key of Object.keys(value)) visit(value[key], [...path, key]);
  })(answer, []);
  console.log(`Each of ${tried} single changes to a real answer makes the comparison fail.`);
}

async function keep(name, value) {
  const file = join(dir, name + ".json");
  await writeFile(file, JSON.stringify(value));
  saved.push(file);
}

// The whole answer that Discord's format asks for, from what v1 says. A field that
// is missing here, or that a later change adds, fails the comparison. Only IDs come
// from the answer itself: checkId says what they must be, and each has one meaning.
function toMessage(row, channel, users, ids, lost) {
  const id = ids.get(row.id);
  checkId(id);
  // Discord reads the time of a message from its ID.
  assert.equal(new Date(Number((BigInt(id) >> 22n) + 1_420_070_400_000n)).getTime(), Date.parse(row.createdAt), "The ID has another time");
  return {
    id, intercord_id: row.id, channel_id: channel.discordId, author: users.get(row.authorId),
    content: row.content, timestamp: row.createdAt, edited_timestamp: row.editedAt ?? null,
    type: row.replyTo ? 19 : 0, flags: 0, mention_everyone: false,
    mentions: [], mention_roles: [], attachments: [], embeds: [],
    ...row.replyTo && {message_reference: {
      channel_id: channel.discordId, message_id: ids.get(row.replyTo) ?? lost, intercord_id: row.replyTo
    }},
    // v1 only drops a deleted parent. No channel here is longer than its window.
    ...row.replyTo && !ids.has(row.replyTo) && {referenced_message: null}
  };
}

function toUser({id, discordId, name}) {
  return {id: discordId, username: id, global_name: name, discriminator: "0", avatar: null};
}

function checkId(id) {
  assert.match(id, /^[1-9][0-9]{0,19}$/);
  assert.ok(BigInt(id) < 2n ** 64n);
}

function toGuild(directory, {version, id, community, name, answer}) {
  const roles = new Map(answer.roles.map(role => [role.intercord_id, role.id]));
  const members = new Map(directory.members.map(member => [member.id, member.discordId]));
  const categories = new Map(answer.channels.filter(row => row.type === 4).map(row => [row.name, row.id]));
  const all = [...roles.values(), ...members.values(), ...categories.values(), ...directory.channels.map(row => row.discordId)];
  all.forEach(checkId);
  assert.equal(new Set(all).size, all.length, "An ID has two meanings");
  assert.equal(roles.get("everyone"), id, "@everyone has the community's ID");

  // Headings and name colors, by Discord's own rule: the highest assigned role
  // that is hoisted, or that has a color.
  for (const member of directory.members) {
    const assigned = directory.roles.filter(role => member.roleIds.includes(role.id)).sort((a, b) => b.position - a.position);
    assert.equal(member.role, assigned.find(role => role.hoist)?.name ?? "Members");
    assert.equal(member.color, assigned.find(role => role.color)?.color ?? "#C0C5CE");
  }

  const names = [...new Set(directory.channels.map(channel => channel.category))];
  const channels = names.flatMap(category => [
    {id: categories.get(category), guild_id: id, type: 4, name: category, parent_id: null, permission_overwrites: []},
    ...directory.channels.filter(channel => channel.category === category).map(channel => ({
      id: channel.discordId, guild_id: id, type: channel.type === "announcement" ? 5 : 0, name: channel.name,
      parent_id: categories.get(category), topic: channel.topic, intercord_id: channel.id,
      intercord_latest_message_id: channel.latestMessageId,
      intercord_public_permissions: channel.publicPermissions, intercord_guest_permissions: channel.guestPermissions,
      permission_overwrites: channel.permissionOverwrites.map(entry => entry.type === "role" ?
        {...entry, type: 0, id: roles.get(entry.id)} : {...entry, type: 1, id: members.get(entry.id)})
    }))
  ]);
  return {
    id, name, owner_id: members.get(directory.ownerId), intercord_id: community, intercord_version: version,
    roles: directory.roles.map(role => ({
      id: roles.get(role.id), intercord_id: role.id, name: role.name, position: role.position, hoist: role.hoist,
      color: role.color ? parseInt(role.color.slice(1), 16) : 0, intercord_color: role.color, permissions: role.permissions
    })),
    members: directory.members.map(member => ({user: toUser(member), roles: member.roleIds.map(role => roles.get(role))})),
    channels: channels.map((channel, position) => ({...channel, position}))
  };
}

// Leaves #general with an edit, a reply and a reply to a deleted message, half
// of them written through each API. Returns the Discord ID of the deleted one.
// The lab accepts ten posts in ten seconds.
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
  const {id} = (await request(target, general)).find(row => row.intercord_id === lost.id);
  await request(target, `${v1("general")}/${lost.id}`, 200, "DELETE");

  const rows = (await request(target, general)).slice(0, 4);
  assert.deepEqual(rows.map(row => [row.content, row.type, Boolean(row.edited_timestamp), row.referenced_message === null]), [
    ["orphan, edited", 19, true, true],
    ["reply-to-an-older-message", 19, false, false],
    ["reply", 19, false, false],
    ["parent, edited 🎮", 0, true, false]
  ]);
  return id;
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
  const second = await compare(target, {expected: sample});
  const names = ({directory}) => ["roles", "members", "channels"].flatMap(key => directory[key].map(row => key + row.id));
  assert.deepEqual(names(second), names(first));
  const ids = ({guild}) => [guild, ...guild.roles, ...guild.channels, ...guild.members.map(row => row.user)].map(row => row.id);
  const foreign = new Set(ids(first));
  assert.deepEqual(ids(second).filter(id => foreign.has(id)), []);

  // Message IDs only count within a host, and the sample's are the same on both.
  // apps/vencord/test/hostRows.test.mjs proves that the client keeps them apart.
  await request(target, "/api/v10/guilds/" + first.guild.id, 404);
  for (const channel of first.directory.channels) await request(target, v10(channel.discordId), 404);
  // Nothing written on the first host shows up here.
  const written = first.history.general.slice(0, 4).map(row => row.content);
  assert.ok(!second.history.general.some(row => written.includes(row.content)));
  console.log("Two hosts with the same local names share no community, role, member or channel ID, and nothing written on one shows on the other.");
}

async function checkOperator(target, before, after) {
  const {directory, guild, history} = after;
  for (const name of hidden) {
    const channel = before.directory.channels.find(row => row.id === name);
    const cursors = [before.history[name][0].id, "18446744073709551615"].map(id => "before=" + id);
    const queries = ["", "limit=4", ...cursors, ...cursors.flatMap(cursor => [`limit=4&${cursor}`, `${cursor}&limit=4`])];
    for (const query of queries) {
      for (const path of [v1(name), v10(channel.discordId)]) await request(target, path + (query && "?" + query), 403);
    }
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
