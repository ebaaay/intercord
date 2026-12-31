import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {results} from "../lib/config.mjs";
import {api, closeSettings, compareLog, openSettings, sessionOf} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {approveSignIn, signIn} from "./sign-in.mjs";

export const title = "AutoMod rules, exemptions and private refusals in two signed-in Vesktop windows";
export const limit = 300_000;
export const operator = (host, options) => startMemberOperator(host, {...options,
  extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const word = "fixtureblockword", notice = "Please use a different word.", forum = "automod-forum";
const button = (within, name) => within.getByRole("button", {name, exact: true});
const field = (within, name) => within.getByRole("textbox", {name, exact: true});

export async function run({operators: [host], openSecond, ...owner}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-automod\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`AutoMod, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.replaceAll("\n", " ").slice(0, 500)}`, {cause: error});
  }

  async function verify() {
    await signIn({...owner, operator: host, actor: "alice"});
    const second = await openSecond();
    await signIn({...second, operator: host, actor: "bob"});
    const charlie = await host.openMember("charlie");
    const {client} = owner, member = second.client, {via} = second.bridge;
    const settings = client.page.getByRole("dialog").filter({hasText: "Server settings"});
    const tokens = {alice: () => sessionOf(host, owner.bridge.via), bob: () => sessionOf(host, via)};
    async function direct(token, path, method, body, status) {
      const response = await api(host, token, path, method, body), text = await response.text();
      assert.equal(response.status, status, `${method} ${path} answered ${response.status} instead of ${status}`);
      return JSON.parse(text);
    }
    const {members} = await host.owner.directory();
    const bob = members.find(({id}) => ![host.owner.memberId, charlie.memberId].includes(id));
    const saves = () => host.received.filter(row => row.method === "PUT" && row.path.endsWith("/automod") && row.status === 200);
    // What the member's window sent with a text, and the answers.
    const sent = (method, end) => host.received.filter(row => row.via === via && row.method === method &&
      new RegExp(end).test(row.path)).map(row => row.status);
    const posts = () => sent("POST", "/channels/general/messages$");
    const refusals = [], rules = [];
    let count = 0;
    // A sentence that breaks the rule. Its number must be found nowhere if it was refused.
    const bad = () => `${word} fixture refusal ${++count}.`;
    async function refused(text, scope, channel = "general", author = bob.id) {
      if (scope) await scope.getByRole("alert").filter({hasText: notice}).first().waitFor();
      refusals.push([143, null, author, channel]);
      assert.deepEqual(await host.collectionsWith(text), [], "A refused text must be stored nowhere");
      for (const hidden of [notice, text]) {
        assert.equal(await client.page.getByText(hidden).count(), 0, "Only the author may see the refusal and its text");
      }
    }
    // The page saves nothing before Save.
    async function change(window, edit, action = 141) {
      const page = await openSettings(window.client, "AutoMod"), before = saves().length;
      await edit(page);
      assert.equal(saves().length, before, "Editing a rule must not write to the host");
      await button(page, "Save changes").click();
      await page.getByText("AutoMod rules saved.", {exact: true}).waitFor();
      assert.equal(saves().length, before + 1);
      if (window === owner) await settings.screenshot({path: join(results, "automod-page.png")});
      await closeSettings(window.client);
      rules.push([action, window === owner ? host.owner.memberId : bob.id]);
    }
    const open = page => page.getByText("Block Custom Words · Enabled", {exact: true}).click();
    const exempt = (name, on) => change(owner, async page => {
      await open(page);
      await page.getByRole("checkbox", {name, exact: true}).setChecked(on);
    });
    async function retype(text) {
      await member.composer.press("Control+a");
      await member.page.keyboard.type(text);
      await member.composer.press("Enter");
    }
    // A window can show a new text before the harness has noted the answer to it.
    const answers = (read, expected, label) => member.eventually(read, expected, label);
    const arrives = text => client.row(text).first().waitFor();
    // After a cut connection the window reads everything again. A refused text must not go out with it.
    async function notAgain(read, expected, label) {
      const socket = () => host.desktopSockets(via).find(wire => wire.readyState === wire.OPEN);
      const from = host.events.length, old = socket();
      old.terminate();
      const ready = () => host.events.slice(from).find(row => row.via === via && row.op === "ready");
      await member.eventually(() => !!socket() && socket() !== old && !!ready(), true, "The member must reconnect");
      await member.eventually(() => host.received.slice(ready().requests).some(row => row.via === via && row.method === "GET" && row.answered !== undefined), true, "The member must read again", 30_000);
      assert.deepEqual(read(), expected, label);
    }

    stage = "a rule saved while the member types";
    const typed = bad();
    host.rememberForumData(word, notice);
    await member.composer.click();
    await member.page.keyboard.type(typed);
    await change(owner, async page => {
      await button(page, "Create keyword rule").click();
      await field(page, "Keywords").fill(word);
      await field(page, "Custom message").fill(notice);
    }, 140);
    assert.equal((await member.composer.innerText()).trim(), typed, "Saving a rule must leave the member's text alone");
    await member.composer.press("Enter");
    await refused(typed, member.page);
    assert.equal((await member.composer.innerText()).trim(), typed, "AutoMod must keep the refused text in the composer");
    await notAgain(posts, [422], "A refused post must not be sent again");
    assert.equal((await member.composer.innerText()).trim(), typed, "A reconnect must keep the refused text");
    const edited = "A revised fixture message";
    await retype(edited);
    await arrives(edited);
    await answers(posts, [422, 200], "Only the explicit, changed attempt should go through");

    stage = "a refused edit";
    const patches = () => sent("PATCH", "/messages/msg-[0-9]+$"), box = member.page.locator(".ic-inline-edit textarea");
    const badEdit = bad();
    await member.action(member.row(edited), "Edit Message");
    await box.fill(badEdit);
    await member.page.keyboard.press("Enter");
    await refused(badEdit, member.page.locator(".ic-inline-edit"));
    assert.equal(await box.inputValue(), badEdit, "The refused edit must stay in its field");
    await client.row(edited).waitFor();
    await notAgain(patches, [422], "A refused edit must not be sent again");
    assert.equal(await box.inputValue(), badEdit, "A reconnect must keep the refused edit");
    const corrected = "A corrected fixture message";
    await box.fill(corrected);
    await box.press("Enter");
    await arrives(corrected);
    await answers(patches, [422, 200], "Only the changed edit should go through");

    stage = "a refused forum post and reply";
    const {state, channel: forumId} = await host.owner.change({action: "create", channel: {name: forum, type: "forum", parent: null,
      forum: {guidelines: "Fixture guidelines", tags: [{id: "fixture-tag", name: "Fixture tag", required: false, restricted: false}]}}});
    assert.equal(state, "saved", "The fixture must create the forum");
    host.rememberDirectory(await host.owner.directory());
    await member.room(forum).click();
    const region = member.page.getByRole("region", {name: forum + " (forum)", exact: true});
    const threads = () => sent("POST", "/forums/[^/]+/threads$"), replies = () => sent("POST", "/threads/[^/]+/messages$");
    const heading = field(region, "New thread title"), starter = field(region, "Starter message");
    const fine = ["Fixture allowed title", "Fixture allowed starter"];
    host.rememberForumData(...fine);
    const attempts = [[bad(), fine[1]], [fine[0], bad()]];
    for (const [index, [title, content]] of attempts.entries()) {
      await heading.fill(title);
      await starter.fill(content);
      await button(region, "Create post").click();
      await member.eventually(() => threads().length, index + 1, "The host must answer the forum post");
      await refused(attempts[index][index], region, forumId);
      assert.deepEqual([await heading.inputValue(), await starter.inputValue()], [title, content], "The refused forum post must stay in its fields");
    }
    assert.deepEqual((await host.forumCounts()).slice(0, 3), [0, 0, 0], "A refused forum post must leave no thread");
    await notAgain(threads, [422, 422], "A refused forum post must not be sent again");
    assert.deepEqual([await heading.inputValue(), await starter.inputValue()], attempts[1], "A reconnect must keep the refused forum post");
    await starter.fill(fine[1]);
    await button(region, "Create post").click();
    const thread = member.page.getByRole("region", {name: fine[0] + " (thread)", exact: true});
    const reply = field(thread, "Reply to thread"), badReply = bad(), goodReply = "Fixture allowed reply";
    host.rememberForumData(goodReply);
    await reply.fill(badReply);
    await button(thread, "Reply").click();
    await refused(badReply, thread, forumId);
    assert.equal(await reply.inputValue(), badReply, "The refused reply must stay in its field");
    await notAgain(replies, [422], "A refused reply must not be sent again");
    assert.equal(await reply.inputValue(), badReply, "A reconnect must keep the refused reply");
    await reply.fill(goodReply);
    await button(thread, "Reply").click();
    await thread.getByText(goodReply, {exact: true}).waitFor();
    await answers(() => [threads(), replies()], [[422, 422, 200], [422, 200]], "Only the changed forum texts should go through");

    stage = "exempt channels and roles";
    await member.room("general").click();
    const post = (token, text, status, channel = "general") => direct(token, `/channels/${channel}/messages`, "POST", {content: text, nonce: randomUUID()}, status);
    const passes = async (text, channel) => {
      await post(tokens.bob(), text, 200, channel);
      assert.ok((await host.collectionsWith(text)).includes("messages"), "An exempt text must be stored");
    };
    const refuses = async (text, channel, token = tokens.bob(), author = bob.id) => {
      assert.deepEqual(await post(token, text, 422, channel), {error: "Unprocessable Entity", code: "automod", message: notice});
      await refused(text, undefined, channel, author);
    };
    await exempt("arcade-fixture", true);
    await passes(bad(), host.second);
    await refuses(bad(), "general");
    const role = async (name, permissions) => (await direct(tokens.alice(), "/role-settings", "POST",
      {name, permissions, color: null, hoist: false, requestId: randomUUID()}, 200)).role.id;
    const hold = (role, give) => direct(tokens.alice(), "/role-settings/members/" + bob.id, "PUT", {generation: bob.generation, role, give, requestId: randomUUID()}, 200);
    const trusted = await role("Fixture Trusted", "0"), manager = await role("Fixture Manager", String(1 << 5));
    await member.eventually(async () => (await host.owner.directory()).roles.length, 3, "The roles must exist");
    await hold(trusted, true);
    await refuses(bad(), "general");
    await exempt("Fixture Trusted", true);
    const trustedText = bad();
    await retype(trustedText);
    await arrives(trustedText);
    await hold(trusted, false);
    const lost = bad();
    await retype(lost);
    await refused(lost, member.page);

    stage = "a member with Manage Guild";
    const menu = async () => {
      await member.pin().click({button: "right"});
      const items = await member.menuItems();
      await member.closeMenu();
      return items.includes("Server Settings");
    };
    async function shut() {
      await member.eventually(menu, false, "A member without the right must not be offered the settings");
      await direct(tokens.bob(), "/automod", "GET", undefined, 403);
      await direct(tokens.bob(), "/automod", "PUT", {revision: saves().length, rules: [], request_id: randomUUID()}, 403);
      await direct(tokens.bob(), "/audit-log", "GET", undefined, 403);
    }
    await shut();
    await hold(manager, true);
    await member.eventually(menu, true, "Manage Guild must open the settings");
    const another = "fixtureotherword";
    host.rememberForumData(another);
    await change(second, async page => {
      await button(page, "Create mention rule").click();
      await page.getByRole("spinbutton", {name: "Mention limit", exact: true}).fill("1");
      await field(page, "Custom message").fill(notice);
    }, 140);
    await change(second, async page => {
      await open(page);
      await field(page, "Keywords").fill([word, another].join("\n"));
    });
    await direct(tokens.bob(), "/audit-log", "GET", undefined, 403);
    const third = async () => {
      await charlie.directory();
      return sessionOf(host, "fixture owner");
    };
    await refuses(`${another} fixture refusal ${++count}.`, "general", await third(), charlie.memberId);
    await refuses(`<@1> <@2> fixture refusal ${++count}.`, "general", await third(), charlie.memberId);
    await passes(bad(), "general");
    await hold(manager, false);
    await shut();
    await refuses(bad(), "general");

    stage = "restart";
    const stored = await direct(tokens.alice(), "/automod", "GET", undefined, 200);
    await host.restart();
    for (const [view, actor] of [[owner, "alice"], [second, "bob"]]) {
      await button(view.client.page, "Check again").click();
      await approveSignIn({...view, operator: host, actor});
      await view.client.room("general").waitFor();
    }
    assert.deepEqual(await direct(tokens.alice(), "/automod", "GET", undefined, 200), stored, "A restart must keep the rules");
    const after = bad();
    await member.room("general").click();
    await retype(after);
    await refused(after, member.page);

    stage = "turning the rule off";
    const until = posts();
    await change(owner, async page => {
      await open(page);
      await page.getByRole("checkbox", {name: "Enabled", exact: true}).first().uncheck();
    });
    assert.deepEqual(posts(), until, "Turning off a rule must not send the refused post");
    await retype(after);
    await arrives(after);

    assert.deepEqual([patches(), threads(), replies()], [[422, 200], [422, 422, 200], [422, 200]], "No refused text may go out later");
    stage = "audit log";
    const {rows, page} = await compareLog(host, client, owner.bridge.via);
    const kept = rows.map((row, index) => [row, page[index]]);
    const blocks = kept.filter(([{action}]) => action === 143);
    assert.deepEqual(blocks.map(([{action, actor, target, channel}]) => [action, actor, target, channel]), refusals, "The log must have one entry for each refused text");
    for (const [{reason, target}, {text, lines}] of blocks) {
      assert.ok(text.startsWith(`AutoMod blocked a message from ${members.find(({id}) => id === target).name} in `) && lines.length === 1 && lines[0] === "With reason " + reason, `A block must name its rule, not say ${text}: ${lines.join(" / ")}`);
    }
    assert.deepEqual(rows.filter(({action}) => action >= 140 && action < 143).map(({action, actor}) => [action, actor]), rules, "The log must say who changed a rule");
  }
}
