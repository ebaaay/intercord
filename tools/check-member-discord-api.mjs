// With the dev gateway built and INTERCORD_TEST_MONGOD set, run this file on Linux.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash, generateKeyPairSync, randomBytes, sign} from "node:crypto";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {request} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {buffer, json} from "node:stream/consumers";
import {setTimeout} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {hostHeaders} from "../services/storage-mongo/tests/port/hostProxy.mjs";

const revision = "d1ab63966a129f93577bf82f5279a573975331c7";
const origin = "https://intercord.test";
const types = {text: 0, voice: 2, category: 4, announcement: 5, forum: 15};
// v1 and v10 share the worker's reads, so both could be wrong in the same way.
// These values come from the fixture. Newest first: content, author, edited, reply target, deleted parent,
// pinned, mentioned people, mentioned roles, everyone.
const written = (community, moderator) => ({
  general: [
    ["Newest row @everyone", 1, false, null, false, false, [], [], false],
    ["Edited reply", 0, true, "msg-2", true, false, [], [], false],
    ["Live parent", 2, false, "msg-1", false, true, [0], [], false],
    [`<@${moderator}> <@&${scoped(community, "role", "badge")}> @everyone A parent to keep in ${community}`, 0, false, null, false,
      false, [1], [scoped(community, "role", "badge")], true]
  ],
  news: [["An announcement in " + community, 0, false, null, false, false, [], [], false]],
  secret: [["Private history in " + community, 0, false, null, false, false, [], [], false]]
});
const order = ["general", "arcade", "news", "secret", "voice", "forum"];
const newest = (a, b) => b.position - a.position;
const ascendingId = (a, b) => BigInt(a.discordId) < BigInt(b.discordId) ? -1 : 1;
const index = rows => Object.fromEntries(rows.map(row => [row.id, row]));
const fetch = (port, token, path, method = "GET", body) => new Promise((resolve, reject) => {
  const headers = {...hostHeaders(new URL(origin).host), ...token && {authorization: "Bearer " + token}, ...body && {"content-type": "application/json"}};
  request({hostname: "127.0.0.1", port, path, method, headers, timeout: 6000}, async response => {
    try {
      resolve({status: response.statusCode, bytes: await buffer(response)});
    } catch (error) {
      reject(error);
    }
  }).on("timeout", function () { this.destroy(new Error("Gateway read timed out")); }).on("error", reject).end(body && JSON.stringify(body));
});
async function read(readRoute, route, status = 200) {
  const answer = await readRoute(route);
  assert.equal(answer.status, status, route);
  return JSON.parse(answer.bytes);
}
// The gateway spaces guild snapshots out and says when to come back.
async function readGuild(readRoute, id) {
  for (let tries = 0; ; tries++) {
    const answer = await readRoute("/api/v10/guilds/" + id);
    if (answer.status !== 429 || tries === 5) return answer;
    await setTimeout(JSON.parse(answer.bytes).retry_after * 1000);
  }
}

function scoped(community, kind, local) {
  const hash = createHash("sha256").update(JSON.stringify(["intercord-id-v1", origin, community, kind, local]));
  return String((hash.digest().readBigUInt64BE() >> 4n) + 1n);
}
function person({id, discordId, username = id, global_name = null, avatar = null}) {
  return {id: discordId, username, global_name, avatar, discriminator: "0", intercord_id: id};
}
function checkHistory(rows, local, people, community, channel, guild, beforeDelete, ids) {
  const authors = index(people);
  const messageIds = Object.fromEntries(rows.map(row => [row.intercord_id, row.id]));
  assert.equal(new Set(Object.values(messageIds)).size, rows.length, "Unique message IDs");
  assert.equal(rows.length, local.length, "Complete history");
  for (const [i, row] of rows.entries()) {
    const message = local[i];
    const reply = message.replyTo;
    assert.deepEqual(
      [row.intercord_id, row.content, row.timestamp, row.edited_timestamp, row.author, row.channel_id, row.type],
      [message.id, message.content, message.createdAt, message.editedAt ?? null, person(authors[message.authorId]), channel, reply ? 19 : 0],
      "History order, content, timestamps, author and type"
    );
    const {everyone, members, roles} = message.mentions ?? {everyone: false, members: [], roles: []};
    assert.deepEqual(
      [row.pinned, row.mentions, row.mention_roles, row.mention_everyone],
      [message.pinned ?? false, members.map(id => person(authors[id])), roles.map(id => scoped(community, "role", id)), everyone],
      "Pins and mentions"
    );
    assert.deepEqual(row.message_reference, reply ? {
      type: 0, guild_id: guild, channel_id: channel, intercord_id: reply,
      message_id: message.parentDeleted ? beforeDelete : messageIds[reply]
    } : undefined, "Reply target");
    assert.equal(row.referenced_message, message.parentDeleted ? null : undefined, "Deleted parent");
    assert.equal(Number(BigInt(row.id) >> 22n) + 1_420_070_400_000, Date.parse(row.timestamp), "Creation time in the message ID");
    ids.add(row.id);
  }
}

function checkSnapshot(guild, directory, stored, metadata, historyIds) {
  const {head, buckets, latest} = directory;
  const people = buckets.flatMap(bucket => bucket.members).sort(ascendingId);
  const users = index(people);
  const {id: community, name, memberDiscordApi} = metadata;
  const gid = scoped(community, "community", community);
  assert.deepEqual(memberDiscordApi, {version: 1, guildId: gid});
  const channelId = id => scoped(community, "channel", id);
  const roleId = id => id === "everyone" ? gid : scoped(community, "role", id);
  assert.deepEqual(
    [guild.id, guild.intercord_id, guild.name, guild.owner_id, guild.icon, guild.intercord_version, guild.intercord_overwrites],
    [gid, community, name, users[head.owner].discordId, null, 1, "all"], "Guild identity and version"
  );
  assert.match(guild.intercord_snapshot, /^[\w-]{16}$/u);
  const icons = index(head.roles);
  assert.deepEqual(guild.roles, [...stored.roles].sort(newest).map(role => ({
    id: roleId(role.id), name: role.name, position: role.position, color: role.color ? Number("0x" + role.color.slice(1)) : 0,
    hoist: role.hoist, permissions: role.permissions, managed: false, mentionable: false,
    intercord_id: role.id, intercord_color: role.color, icon: icons[role.id].icon, unicode_emoji: icons[role.id].emoji
  })), "Stored role order, names, colors, hoist and bits");
  assert.deepEqual([...head.roles].sort(newest).map(role => [role.id, role.name, role.position, role.color, role.hoist]),
    guild.roles.map(role => [role.intercord_id, role.name, role.position, role.intercord_color, role.hoist]), "Directory roles");
  const assignments = new Map(stored.assignments.map(row => [row.member, row.roleIds]));
  assert.deepEqual(guild.members, people.map(member => {
    const roleIds = assignments.get(member.id) ?? [];
    assert.deepEqual([...member.roleIds].sort(), [...roleIds].sort(), "Stored role assignments");
    return {user: person(member), roles: member.roleIds.map(roleId), nick: null};
  }), "Directory members and assignments");
  const channels = index(stored.channels);
  assert.deepEqual(guild.channels, head.channels.map((channel, position) => {
    const row = channels[channel.id];
    assert.deepEqual([channel.name, channel.type, channel.categoryId ?? null, channel.topic ?? null, channel.slowmode ?? 0],
      [row.name, row.type, row.parentId, row.topic, row.slowmode], "Directory channel compared with storage");
    const source = row.permissionsMode === "category" ? channels[row.parentId] : row;
    return {
      id: channelId(row.id), guild_id: gid, type: types[row.type], name: row.name, position,
      parent_id: row.parentId === null ? null : channelId(row.parentId), topic: row.topic, rate_limit_per_user: row.slowmode,
      last_message_id: latest[row.id] ? historyIds[row.id] : null,
      permission_overwrites: source.overwrites.map(rule => ({
        id: rule.type === "role" ? roleId(rule.id) : users[rule.id].discordId,
        type: rule.type === "role" ? 0 : 1, allow: rule.allow, deny: rule.deny
      })),
      intercord_id: row.id
    };
  }), "Directory visibility, order, category, latest message and stored overwrites");
}

// These are the actions this fixture exposes through signed-in history and the
// directory. Include negative bits in the mask so unexpected grants fail too.
const offered = {text: ["canSend", "canAttach", "canReact"], voice: ["canConnect", "canSpeak"], forum: ["canPost"], category: []};
offered.announcement = offered.text;
function hostRights(channel) {
  const view = 1 << 10, history = view | 1 << 16;
  // The host reserves posting announcements for members who manage messages.
  const send = history | 1 << 11 | (channel.type === "announcement" ? 1 << 13 : 0);
  const connect = view | 1 << 20;
  const actions = {canSend: send, canAttach: send | 1 << 15, canReact: history | 1 << 6,
    canPost: send, canConnect: connect, canSpeak: connect | 1 << 21};
  for (const field of offered[channel.type]) assert.equal(typeof channel[field], "boolean", `${field} in ${channel.id}`);
  const expected = [[channel.type === "voice" ? view : history, true]];
  for (const [field, required] of Object.entries(actions)) {
    if (field in channel) expected.push([required, channel[field]]);
  }
  return expected;
}

async function signIn({port, community, people}, privateKey) {
  const tokens = [];
  for (const {member, discordId} of people) {
    const iat = Date.now();
    const claims = {iss: "https://id.intercord.test", aud: origin, community_id: community, discord_id: discordId,
      sub: member, jti: randomBytes(32).toString("base64url"), iat, exp: iat + 100_000, intent: "resume"};
    const payload = "icp2." + Buffer.from(JSON.stringify(claims)).toString("base64url");
    const proof = payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url");
    const answer = await fetch(port, null, `/v1/communities/${community}/membership/resume`, "POST", {proof});
    assert.equal(answer.status, 200, "The fixture member must resume through the gateway");
    const {credential} = JSON.parse(answer.bytes);
    assert.equal(typeof credential, "string");
    tokens.push(credential);
  }
  return tokens;
}

async function checkHost({port, community, tokens, parent, people: actors}, other, save, plant) {
  const base = "/v1/communities/" + community;
  const host = token => path => fetch(port, token, path);
  const metadata = await read(host(), base);
  const {guildId} = metadata.memberDiscordApi;
  const path = id => `/api/v10/channels/${scoped(community, "channel", id)}/messages`;
  await read(host(), path("general"), 401);
  await read(host(other.tokens[0]), path("general"), 401);
  const stored = await read(host(tokens[0]), base + "/roles");
  const truth = written(community, actors[1].discordId);
  const ids = new Set([guildId, parent]);

  for (const [i, token] of tokens.entries()) {
    const signedIn = host(token);
    const directory = await read(signedIn, base + "/directory");
    const people = directory.buckets.flatMap(bucket => bucket.members);
    assert.equal(people.length, 3);
    for (const {member, discordId, profile} of actors) {
      const {roleIds: _, generation: __, ...shown} = people.find(({id}) => id === member);
      assert.deepEqual(shown, {id: member, discordId, ...profile}, "The profile that the member joined with");
    }
    const visible = directory.head.channels;
    assert.deepEqual(visible.map(row => row.id), order.filter(id => i === 0 || id !== "secret"), "Visibility and position must match the fixture");
    const missing = await signedIn("/api/v10/channels/1/messages");
    assert.equal(missing.status, 403);
    assert.deepEqual(JSON.parse(missing.bytes), {message: "Missing Access", code: 50001});
    const foreign = scoped(other.community, "channel", "general");
    assert.deepEqual(await signedIn(`/api/v10/channels/${foreign}/messages`), missing);
    if (i === 0) {
      const unknown = await readGuild(signedIn, "1");
      assert.equal(unknown.status, 404);
      assert.deepEqual(await readGuild(signedIn, scoped(other.community, "community", other.community)), unknown);
    }
    const latest = {};
    for (const {id, type} of stored.channels) {
      if (![0, 5].includes(types[type]) || !visible.some(row => row.id === id)) {
        assert.deepEqual(await signedIn(path(id)), missing, "Denied and missing channels must return identical bytes");
        assert.deepEqual(await signedIn(path(id) + "?limit=2&before=" + parent), missing, "A cursor must not change a refusal");
        continue;
      }
      const legacy = await read(signedIn, base + "/channels/" + id + "/messages?with=pins,mentions");
      const local = legacy.messages.toReversed();
      const check = rows => checkHistory(rows, local, people, community, scoped(community, "channel", id), guildId, parent, ids);
      const full = await read(signedIn, path(id));
      check(full);
      const actor = user => actors.findIndex(({discordId}) => discordId === user.id);
      assert.deepEqual(full.map(row => [row.content, actor(row.author), row.edited_timestamp !== null,
        row.message_reference?.intercord_id ?? null, row.referenced_message === null,
        row.pinned, row.mentions.map(actor), row.mention_roles, row.mention_everyone]), truth[id], "History as the fixture wrote it");
      if (plant && id === "general") {
        const wrong = structuredClone(full);
        wrong[0].content += " (planted)";
        assert.throws(() => check(wrong), /History order, content/);
        wrong[0] = full[0];
        wrong[1].message_reference.message_id = "1";
        assert.throws(() => check(wrong), /Reply target/);
        wrong[1] = full[1];
        wrong[3].mention_roles = [];
        assert.throws(() => check(wrong), /Pins and mentions/);
      }
      assert.equal(directory.latest[id], full[0].intercord_id, "Directory latest message must match v10");
      latest[id] = full[0].id;
      save({history: full});
      let cursor;
      for (let offset = 0; ; offset += 2) {
        const page = await read(signedIn, path(id) + "?limit=2" + (cursor ? "&before=" + cursor : ""));
        assert.deepEqual(page, full.slice(offset, offset + 2), "The cursor must traverse the same rows once");
        save({history: page});
        if (!page.length) break;
        cursor = page.at(-1).id;
      }
      if (id === "general") {
        const pastDeleted = await read(signedIn, path(id) + "?limit=2&before=" + parent);
        assert.deepEqual(pastDeleted, full.slice(-1), "Paging past a deleted parent must preserve the cursor");
        save({history: pastDeleted});
      }
    }

    const guild = await read(() => readGuild(signedIn, guildId), "guild snapshot");
    const check = snapshot => checkSnapshot(snapshot, directory, stored, metadata, latest);
    check(guild);
    if (plant) {
      const wrong = structuredClone(guild);
      wrong.roles[0].hoist = !wrong.roles[0].hoist;
      assert.throws(() => check(wrong), /Stored role order/);
      console.log("Member API rejected four planted answers: message content, reply target, mentioned role and role hoist");
      plant = false;
    }
    const viewer = actors[i].discordId;
    const rights = Object.fromEntries(guild.channels.map((channel, position) => [channel.id, hostRights(visible[position])]));
    save({guild, viewer, rights});
    for (const row of [...guild.roles, ...guild.channels, ...guild.members.map(member => member.user)]) ids.add(row.id);
  }
  return ids;
}

if (process.argv[2] === "--fixture") {
  const {publicKey, privateKey} = generateKeyPairSync("ed25519");
  console.log(Buffer.from(publicKey.export({format: "jwk"}).x, "base64url").toString("hex"));
  const hosts = await json(process.stdin);
  for (const host of hosts) host.tokens = await signIn(host, privateKey);
  const work = mkdtempSync(join(tmpdir(), "member-discord-api-"));
  try {
    const files = [];
    const save = data => {
      const file = join(work, `${files.length}.json`);
      files.push(file);
      writeFileSync(file, JSON.stringify(data));
    };
    const first = await checkHost(hosts[0], hosts[1], save, true);
    const second = await checkHost(hosts[1], hosts[0], save, false);
    assert.deepEqual([...first].filter(id => second.has(id)), [], "The two communities must share no wire ID");

    const checkout = join(work, "serein");
    const git = (...args) => execFileSync("git", args, {cwd: work, stdio: "inherit"});
    git("init", "--quiet", checkout);
    git("-C", checkout, "fetch", "--quiet", "--depth=1", "https://github.com/ViceVerse-cz/Serein.git", revision);
    git("-C", checkout, "checkout", "--quiet", "--detach", "FETCH_HEAD");
    execFileSync(process.execPath, [fileURLToPath(new URL("./check-serein.mjs", import.meta.url)), checkout, ...files, "--fetch"], {
      stdio: "inherit", env: {...process.env, RUSTUP_TOOLCHAIN: "1.100.1", CARGO_TARGET_DIR: join(work, "serein-target")}
    });
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
} else {
  assert.equal(process.argv.length, 2, "Usage: node tools/check-member-discord-api.mjs");
  assert.ok(process.env.INTERCORD_TEST_MONGOD, "Set INTERCORD_TEST_MONGOD to the pinned executable");
  execFileSync("rustup", ["toolchain", "install", "1.100.1", "--profile", "minimal", "--no-self-update"], {stdio: "inherit"});
  execFileSync("cargo", ["test", "--locked", "--manifest-path", "services/storage-mongo/Cargo.toml", "--test", "port", "--",
    "--ignored", "--exact", "discord_api::member_discord_api", "--nocapture"], {stdio: "inherit"});
}
