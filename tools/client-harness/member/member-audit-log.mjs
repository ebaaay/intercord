import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {api, closeSettings, compareLog, openSettings, sessionOf} from "./audit-log.mjs";
import {photo} from "./member-icon.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn, staysSignedIn} from "./sign-in.mjs";

export const title = "The audit log shows every kind of moderator action as MongoDB has it, in two signed-in Vesktop windows";
export const limit = 300_000;
export const operator = (host, options) => startMemberOperator(host, {...options, pictures: true,
  extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const bits = (...list) => String(list.reduce((sum, bit) => sum | 1n << BigInt(bit), 0n));
// Invite, kick, ban, manage channels, manage server, manage messages, manage roles, time out, pin messages, add and manage expressions.
const staff = bits(0, 1, 2, 4, 5, 13, 28, 30, 40, 43, 51);

// Types in docs/audit-log.md that this scenario cannot cause, and why. Whoever gives one of them
// a route takes it out of here and causes it below, or names the scenario that does.
const elsewhere = new Map([
  ...[50, 51, 52].map(action => [action, "webhooks: the storage worker only, no route yet"]),
  ...[28, 81, 82].map(action => [action, "bots: the storage worker only, no route yet"]),
  ...[100, 101].map(action => [action, "scheduled events: the storage worker only, no route yet"])
]);

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-audit-log\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Audit log, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.replaceAll("\n", " ").slice(0, 4000)}`, {cause: error});
  }

  async function verify() {
    // Every action type in the table of docs/audit-log.md, so that a type documented there cannot be forgotten here.
    const documented = (await readFile(new URL("../../../docs/audit-log.md", import.meta.url), "utf8"))
      .split("| `action_type` | Target |\n| --- | --- |\n")[1]?.split("\n\n")[0]
      .split("\n").flatMap(row => row.split("|")[1].split(",").map(Number));
    assert.ok(documented?.every(Number.isInteger), "docs/audit-log.md must have a table with the number of every action type");
    const second = await openSecond();
    await signIn({...first, operator: host, actor: "alice"});
    await signIn({...second, operator: host, actor: "bob"});
    let third = await host.openMember("charlie");
    const windows = {alice: first, bob: second};
    const fixture = async member => {
      await member.directory();
      return sessionOf(host, "fixture owner");
    };
    const token = async who => windows[who] ? sessionOf(host, windows[who].bridge.via) : fixture(third);
    const people = (await host.owner.directory()).members;
    const ids = {alice: host.owner.memberId, charlie: third.memberId};
    ids.bob = people.find(({id}) => !Object.values(ids).includes(id)).id;
    const names = Object.fromEntries(Object.entries(ids).map(([who, id]) => [who, people.find(member => member.id === id).name]));
    const generation = async who => (await host.owner.directory()).members.find(({id}) => id === ids[who]).generation;

    // One request, repeated only if the host says to wait.
    async function send(who, path, method, body, status = 200) {
      for (;;) {
        const response = await api(host, await token(who), path, method, body), text = await response.text();
        if (response.status === 429) {
          await delay(JSON.parse(text).retryAfterMs);
          continue;
        }
        assert.equal(response.status, status, `${who}: ${method} ${path} answered ${response.status} instead of ${status}`);
        return text ? JSON.parse(text) : undefined;
      }
    }
    const before = await host.auditLog(), expected = [];
    // What must be in the log: who did what to whom, why, and the lines about what changed.
    const did = (action, who, target, text, lines = [], more = {}) => expected.push({action, actor: who && ids[who], target, text, lines, ...more});
    const request = () => ({request_id: randomUUID()});
    const role = (name, permissions = "0") => ({name, permissions, color: null, hoist: false, requestId: randomUUID()});
    // The log is read after the third member has left, and then shows no name of theirs.
    const {alice, bob} = names, charlie = "Member " + ids.charlie.slice(2, 10);

    stage = "without the right";
    const refusedLog = async who => {
      for (const path of ["/audit-log", "/audit-log?actor=" + ids[who], "/audit-log?action=24"]) await send(who, path, "GET", undefined, 403);
      const {client} = windows[who];
      await client.eventually(async () => {
        await client.pin().click({button: "right"});
        const items = await client.menuItems();
        await client.closeMenu();
        return items.length > 0 && !items.includes("Server Settings");
      }, true, "A member without rights must not be offered the settings");
    };
    await refusedLog("bob");

    stage = "roles";
    const steward = (await send("alice", "/role-settings", "POST", role("Fixture Steward", staff))).role.id;
    did(30, "alice", steward, `${alice} created the role Fixture Steward`, [/Granted: .*Manage Roles/]);
    await send("alice", "/role-settings/members/" + ids.bob, "PUT", {generation: 1, role: steward, give: true, requestId: randomUUID()});
    did(25, "alice", ids.bob, `${alice} updated roles for ${bob}`, ["Added the role Fixture Steward"]);
    await send("bob", "/audit-log", "GET", undefined, 403);
    const page = await openSettings(first.client, "Roles");
    await page.getByRole("button", {name: "Fixture Steward", exact: true}).click();
    await page.locator("label.vc-form-switch-wrapper").filter({hasText: "View Audit Log"}).click();
    await page.getByRole("button", {name: "Save changes", exact: true}).click();
    await page.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
    await closeSettings(first.client);
    did(31, "alice", steward, `${alice} updated the role Fixture Steward`, ["Granted: View Audit Log"]);
    const helper = (await send("bob", "/role-settings", "POST", role("Fixture Helper"))).role.id;
    did(30, "bob", helper, `${bob} created the role Fixture Greeter`);
    const guest = (await send("bob", "/role-settings", "POST", role("Fixture Guest"))).role.id;
    did(30, "bob", guest, `${bob} created the role Fixture Guest`);
    const rename = {from: {name: "Fixture Helper"}, to: {name: "Fixture Greeter"}, requestId: randomUUID()};
    await send("bob", "/role-settings/" + helper, "PATCH", rename);
    await send("bob", "/role-settings/" + helper, "PATCH", rename);
    did(31, "bob", helper, `${bob} updated the role Fixture Greeter`, ["Changed the name from Fixture Helper to Fixture Greeter"]);
    await send("bob", "/role-settings/order", "PUT", {from: [steward, helper, guest], to: [steward, guest, helper], requestId: randomUUID()});
    did(33, "bob", null, `${bob} changed the order of the roles`, [/Fixture Greeter: Moved from 2 to 1/, new RegExp(guest + ": Moved from 1 to 2")]);
    await send("bob", "/role-settings/" + guest, "DELETE", {requestId: randomUUID()});
    did(32, "bob", guest, `${bob} deleted the role Fixture Guest`);
    await send("bob", "/role-settings/" + steward, "DELETE", {requestId: randomUUID()}, 403);

    stage = "channels";
    const place = (parent, after) => ({parent, after});
    const create = async (name, type, more) => (await send("bob", "/channel-settings", "POST", {name, type, parent: null, ...more, ...request()})).channel;
    const room = await create("fixture-log-room", "text");
    did(10, "bob", room, `${bob} created a text channel #fixture-log-lounge`, ["Set the name to fixture-log-room"]);
    const forum = await create("fixture-log-forum", "forum", {forum: {guidelines: "Fixture guidelines", tags: [{id: "fixture-tag", name: "Fixture tag", required: false, restricted: false}]}});
    did(10, "bob", forum, `${bob} created a forum channel #fixture-log-forum`);
    await send("bob", "/channel-settings/" + room, "PATCH", {changes: {name: {from: "fixture-log-room", to: "fixture-log-lounge"}, slowmode: {from: 0, to: 5}}, ...request()});
    did(11, "bob", room, `${bob} made changes to #fixture-log-lounge`, ["Changed the name from fixture-log-room to fixture-log-lounge", /^Set slowmode to 5 seconds *$/]);
    const rule = async (from, to) => send("bob", "/channel-permissions/" + room, "PATCH", {changes: [{type: "role", id: helper,
      from: {allow: from[0], deny: from[1]}, to: {allow: to[0], deny: to[1]}}], ...request()});
    await rule(["0", "0"], ["0", bits(13)]);
    did(13, "bob", room, `${bob} created channel overrides for #fixture-log-lounge`, ["Denied for Fixture Greeter: Manage Messages"]);
    await rule(["0", bits(13)], [bits(13), "0"]);
    did(14, "bob", room, `${bob} updated channel overrides for #fixture-log-lounge`, ["Granted for Fixture Greeter: Manage Messages"]);
    await rule([bits(13), "0"], ["0", "0"]);
    did(15, "bob", room, `${bob} removed channel overrides for #fixture-log-lounge`, ["Reset for Fixture Greeter: Manage Messages"]);
    // The moderator does not see the hidden channel, so it is no neighbour for them.
    const order = (await host.owner.directory()).channels.filter(({id, categoryId}) => !categoryId && id !== host.hidden).map(({id}) => id);
    await send("bob", `/channel-settings/${room}/move`, "POST", {from: place(null, order[order.indexOf(room) - 1]), to: place(null, null), ...request()});
    did(16, "bob", room, `${bob} moved #fixture-log-lounge`, [/^Moved from \d+ to 0$/]);
    const gone = await create("fixture-log-gone", "text");
    did(10, "bob", gone, `${bob} created a text channel fixture-log-gone`);
    await send("bob", `/channel-settings/${gone}/delete`, "POST", {name: "fixture-log-gone", ...request()});
    did(12, "bob", gone, `${bob} removed fixture-log-gone`);

    stage = "invites";
    const {invite, code} = await send("bob", "/invites", "POST", {max_age: 3600, max_uses: 5, ...request()});
    did(40, "bob", invite.id, `${bob} created an invite`, ["Which expires after 5 uses"]);
    await send("bob", "/invites/revoke", "POST", {id: invite.id, ...request()});
    did(42, "bob", invite.id, `${bob} deleted an invite`, ["Uses left was 5"]);

    stage = "messages, threads and AutoMod";
    const say = (content, status) => send("charlie", "/channels/general/messages", "POST", {content, nonce: randomUUID()}, status);
    const kept = "Fixture words of a member that a moderator deletes";
    const {id: message} = await say(kept);
    const pin = "/channels/general/pins/" + message;
    await send("charlie", pin, "PUT", undefined, 403);
    for (const [method, action, verb, line] of [["PUT", 74, "pinned", "message_id: " + message], ["DELETE", 75, "unpinned", "message_id was " + message]]) {
      await send("bob", pin, method, undefined, 204);
      await send("bob", pin, method, undefined, 204);
      did(action, "bob", ids.charlie, `${bob} ${verb} a message by ${charlie} in #general`, [line], {channel: "general"});
    }
    await send("bob", "/channels/general/messages/" + message, "DELETE", {nonce: randomUUID()}, 204);
    did(72, "bob", ids.charlie, `${bob} deleted a message by ${charlie} in #general`, [], {channel: "general"});
    const {thread} = await send("charlie", `/forums/${forum}/threads`, "POST", {title: "Fixture log thread", content: "Fixture log starter", tags: [], nonce: randomUUID()});
    host.rememberForumData("Fixture log thread", "Fixture log starter", thread.id);
    for (const [change, line] of [[{pinned: true}, "Pinned the thread"], [{locked: true}, /Locked the thread/], [{archived: true}, "Closed the thread"]]) {
      await send("bob", "/threads/" + thread.id, "PATCH", {...change, nonce: randomUUID()});
      did(111, "bob", thread.id, `${bob} made changes to the thread ${thread.id}`, [line], {channel: forum});
    }
    const word = {id: "fixture-words", name: "Fixture words", enabled: true, trigger_type: 1, keyword_filter: ["fixturelogword"], allow_list: [], exempt_roles: [], exempt_channels: []};
    const rules = (revision, list) => send("bob", "/automod", "PUT", {revision, rules: list, ...request()});
    await rules(0, [word]);
    did(140, "bob", word.id, `${bob} created the AutoMod rule Fixture words`, [/fixturelogword/]);
    const blocked = "Fixture sentence with fixturelogword inside";
    assert.equal((await say(blocked, 422)).code, "automod");
    did(143, null, ids.charlie, `AutoMod blocked a message from ${charlie} in #general`, [], {reason: word.name, channel: "general"});
    await rules(1, [{...word, name: "Fixture terms"}]);
    did(141, "bob", word.id, `${bob} updated the AutoMod rule Fixture terms`, ["Changed Name from Fixture words to Fixture terms"]);
    await rules(2, []);
    did(142, "bob", word.id, `${bob} deleted the AutoMod rule Fixture terms`);

    stage = "emoji, stickers and the banner";
    const {memberDiscordApi: {guildId}} = await (await host.request("Discord route assertion", "/v1/communities/" + acceptanceTarget.id)).json();
    // One request in Discord's form, as JSON or as the form of an upload.
    const discord = async (path, method = "GET", body, status = 200, who = "bob") => {
      const form = body instanceof FormData && new Response(body);
      const bytes = form ? Buffer.from(await form.arrayBuffer()) : body && JSON.stringify(body);
      for (;;) {
        const response = await host.request("Discord route assertion", `/api/v10/guilds/${guildId}${path}`, {method, body: bytes,
          headers: {authorization: await token(who), ...body && {"content-type": form ? form.headers.get("content-type") : "application/json"}}});
        const text = await response.text();
        if (response.status === 429) {
          await delay(JSON.parse(text).retry_after * 1000);
          continue;
        }
        assert.equal(response.status, status, `${who}: ${method} ${path} answered ${response.status} instead of ${status}`);
        return text ? JSON.parse(text) : undefined;
      }
    };
    const {roles: drawable, channels: numbered} = await discord(""), number = id => numbered.find(({intercord_id}) => intercord_id === id).id;
    const picture = color => photo(color, 200, 200).buffer, image = color => "data:image/png;base64," + picture(color).toString("base64");
    const sticker = name => {
      const form = new FormData();
      for (const [key, value] of Object.entries({name, description: "Fixture description", tags: "fixture, arcade"})) form.append(key, value);
      form.append("file", new Blob([picture("blue")], {type: "image/png"}), "fixture.png");
      return form;
    };
    await discord("/emojis", "POST", {name: "fixture_refused", image: image("green")}, 403, "charlie");
    await discord("/stickers", "POST", sticker("Fixture refused"), 403, "charlie");
    const {id: emoji} = await discord("/emojis", "POST", {name: "fixture_frog", image: image("green")}, 201);
    did(60, "bob", emoji, `${bob} created the emoji fixture_frog`, ["With the name fixture_frog"]);
    for (let twice = 0; twice < 2; twice++) await discord("/emojis/" + emoji, "PATCH", {name: "fixture_toad"});
    did(61, "bob", emoji, `${bob} updated the emoji fixture_toad`, ["Changed the name from fixture_frog to fixture_toad"]);
    await discord("/emojis/" + emoji, "DELETE", undefined, 204);
    did(62, "bob", emoji, `${bob} deleted the emoji fixture_toad`, ["Name was fixture_toad"]);
    const {id: stuck} = await discord("/stickers", "POST", sticker("Fixture cat"), 201);
    did(90, "bob", stuck, `${bob} created the sticker Fixture cat`, ["With the name Fixture cat", "With the description Fixture description", "With the tags fixture, arcade"]);
    for (let twice = 0; twice < 2; twice++) await discord("/stickers/" + stuck, "PATCH", {name: "Fixture dog", description: null});
    did(91, "bob", stuck, `${bob} updated the sticker Fixture dog`, ["Changed the name from Fixture cat to Fixture dog", "Cleared the description"]);
    await discord("/stickers/" + stuck, "DELETE", undefined, 204);
    did(92, "bob", stuck, `${bob} deleted the sticker Fixture dog`, ["Name was Fixture dog", "Tags was fixture, arcade"]);
    const drawn = "/roles/" + drawable.find(({intercord_id}) => intercord_id === helper).id;
    await discord(drawn, "PATCH", {unicode_emoji: "🎮"});
    did(31, "bob", helper, `${bob} updated the role Fixture Greeter`, ["Set the unicode emoji"]);
    await discord(drawn, "PATCH", {icon: image("green")});
    did(31, "bob", helper, `${bob} updated the role Fixture Greeter`, ["Set the icon", "Removed the unicode emoji"]);
    await discord("", "PATCH", {banner: image("blue")});
    did(1, "bob", null, `${bob} made changes to Fixture Log Arcade`, ["Set the server banner"]);
    await discord("", "PATCH", {banner: null});
    did(1, "bob", null, `${bob} made changes to Fixture Log Arcade`, ["Removed the server banner"]);

    stage = "onboarding";
    const question = {type: 0, title: "Fixture question", single_select: false, required: false, in_onboarding: true,
      options: [{title: "Fixture answer", channel_ids: [number("general")]}]};
    const {prompts: [{id: prompt}]} = await discord("/onboarding", "PUT", {enabled: false, default_channel_ids: [number("general")], prompts: [question]});
    did(163, "bob", prompt, `${bob} created a new customization question`, ["With the title Fixture question", "Created answer Fixture answer: general"]);
    did(166, "bob", null, `${bob} started onboarding for this server`, ["Added the default channel general"]);
    await discord("/onboarding", "PUT", {default_channel_ids: [number("general"), number(room)], prompts: [{...question, id: prompt, title: "Fixture topic"}]});
    did(164, "bob", prompt, `${bob} updated the customization question Fixture topic`, ["Changed the title from Fixture question to Fixture topic"]);
    did(167, "bob", null, `${bob} updated onboarding for this server`, ["Added the default channel fixture-log-lounge"]);
    await discord("/onboarding", "PUT", {prompts: []});
    did(165, "bob", prompt, `${bob} deleted the customization question Fixture topic`, ["Title was Fixture topic"]);

    stage = "members";
    const moderate = async (path, reason, more, action, text, lines) => {
      const body = {target: ids.charlie, reason, ...more, ...request()};
      await send("bob", path, "POST", body);
      await send("bob", path, "POST", body);
      did(action, "bob", ids.charlie, text, lines, {reason});
    };
    const at = async () => ({target_generation: await generation("charlie")});
    await moderate("/moderation/timeouts", "Fixture log timeout", {...await at(), duration_seconds: 60}, 24, `${bob} updated ${charlie}`, [/^Set timeout for user until /]);
    await moderate("/moderation/timeout-removals", "Fixture log pardon", await at(), 24, `${bob} updated ${charlie}`, ["Removed timeout"]);
    await send("bob", "/moderation/kicks", "POST", {target: ids.alice, target_generation: 1, reason: "Fixture log refused", ...request()}, 403);
    await moderate("/moderation/kicks", "Fixture log kick", await at(), 20, `${bob} kicked ${charlie}`);
    third = await host.openMember("charlie");
    await moderate("/bans", "Fixture log ban", {}, 22, `${bob} banned ${charlie}`);
    await moderate("/bans/removals", "Fixture log unban", {}, 23, `${bob} removed the ban for ${charlie}`);

    // Only now, because a fixture member who joins expects the first name.
    stage = "settings and ownership";
    const {revision, ...from} = await send("bob", "/settings", "GET");
    await send("bob", "/settings", "PUT", {revision, from, ...from, name: "Fixture Log Arcade", ...request()});
    did(1, "bob", null, `${bob} made changes to Fixture Log Arcade`, ["Set the server name to Fixture Log Arcade"]);
    const {revision: owned} = await send("alice", "/ownership", "GET");
    await send("bob", "/ownership/consent", "POST", {revision: owned});
    await send("alice", "/ownership/transfer", "POST", {target: ids.bob, target_generation: 1, revision: owned, ...request()});
    did(1, "alice", null, `${alice} made changes to Fixture Log Arcade`, ["Passed ownership to " + bob]);
    const caused = new Set(expected.map(({action}) => action));
    const missing = documented.filter(action => !caused.has(action) && !elsewhere.has(action)), unknown = [...caused].filter(action => !documented.includes(action));
    assert.ok(!missing.length, "The scenario must cause every action type in docs/audit-log.md, but lacks " + missing.join(", "));
    const named = [...elsewhere.keys()].filter(action => caused.has(action));
    assert.ok(!named.length, "The scenario causes these action types, so they are no exceptions any more: " + named.join(", "));
    assert.ok(!unknown.length, "docs/audit-log.md must list every action type that the scenario causes, but lacks " + unknown.join(", "));

    async function check() {
      const {rows, page} = await compareLog(host, second.client, second.bridge.via);
      assert.deepEqual(rows.slice(0, before.length), before.toReversed(), "Earlier entries must stay as they were");
      assert.deepEqual(rows.slice(before.length).map(({action, actor, target, reason, channel}) => [action, actor, target ?? null, reason, channel]),
        expected.map(({action, actor, target, reason, channel}) => [action, actor ?? null, target, reason, channel]),
        "MongoDB must have one entry for each action, in order, and none for a refused or repeated one");
      const wrong = [];
      for (const [index, {text, lines, reason}] of expected.entries()) {
        const entry = page[before.length + index];
        if (entry.text !== text) wrong.push(`"${entry.text}" instead of "${text}"`);
        for (const line of [...lines, ...reason ? ["With reason " + reason] : []]) {
          if (!entry.lines.some(shown => line instanceof RegExp ? line.test(shown) : shown === line)) wrong.push(`"${entry.lines.join(" / ")}" without "${line}"`);
        }
      }
      assert.ok(!wrong.length, "The page must say who did what to whom, why and what changed: " + wrong.join("; "));
      // An entry keeps no words of a member and no invite code.
      for (const secret of [kept, blocked, code]) assert.ok(!(await host.collectionsWith(secret)).includes("audit_log"), "The log must hold no message or code");
      return rows;
    }
    stage = "comparison";
    const rows = await check();
    // The former owner is an ordinary member now.
    stage = "after losing the right";
    await refusedLog("alice");

    stage = "restart";
    await staysSignedIn(host, [second], () => host.restart());
    assert.deepEqual(await check(), rows, "A restart must keep every entry");
  }
}
