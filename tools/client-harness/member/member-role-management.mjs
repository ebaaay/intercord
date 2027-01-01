/* global window -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {approveSignIn, signIn} from "./sign-in.mjs";

export const title = "Role management, hierarchy, inheritance and revocation in two signed-in Vesktop profiles";
export const limit = 480_000;
export const operator = (host, options) => startMemberOperator(host, {...options,
  extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const base = "/v1/communities/" + acceptanceTarget.id;
const category = "Fixture ranks category", room = "fixture-ranks-room", opening = "Fixture ranks opening post";
// Crown stays above the member's own role, Warden. Scout and Runner are the member's.
const crown = "Fixture Crown", warden = "Fixture Warden", scout = "Fixture Scout", runner = "Fixture Runner";
const send = 1n << 11n, ban = 1n << 2n;
const button = (scope, name) => scope.getByRole("button", {name, exact: true});

function screen(desktop, host) {
  const {client, bridge: {via, faults}} = desktop, {page} = client;
  const dialog = page.getByRole("dialog").filter({hasText: "Server settings"});
  const roleName = dialog.getByRole("textbox", {name: "Role name", exact: true});
  const option = name => button(dialog, name);
  const permission = name => dialog.locator("label.vc-form-switch-wrapper").filter({has: page.getByText(name, {exact: true})});
  const log = page.getByRole("log", {name: "Messages in " + room, exact: true});
  const wait = (read, expected, label, milliseconds) => client.eventually(read, expected, label, milliseconds);
  const saved = () => wait(() => dialog.getByRole("group", {name: "Unsaved changes"}).count(), 0, "The change must be saved");
  const socket = () => host.desktopSockets(via).find(wire => wire.readyState === wire.OPEN);
  const order = () => dialog.getByRole("list", {name: "Roles, highest first"}).getByRole("listitem").locator("bdi").allTextContents();
  return {client, page, via, faults, dialog, roleName, option, permission, log, wait, saved, socket, order,
    auth: () => host.received.findLast(row => row.via === via && row.method === "GET" &&
      row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization,
    notice: (from, op, kind) => host.events.slice(from).find(row => row.via === via && row.op === op && (!kind || row.kind === kind)),
    async menuOffersSettings() {
      await client.pin().click({button: "right"});
      const items = await client.menuItems();
      await client.closeMenu();
      return items.includes("Server Settings");
    },
    async open(section) {
      await client.pin().click({button: "right"});
      await client.choose("Server Settings");
      if (section) await option(section).click();
    },
    async close() {
      await saved();
      await page.keyboard.press("Escape");
      await dialog.waitFor({state: "hidden"});
    },
    async save() {
      await option("Save changes").click();
      await saved();
      await option("Create role").waitFor();
    },
    async create(name, permissions = []) {
      await option("Create role").click();
      await roleName.fill(name);
      for (const each of permissions) await permission(each).click();
      await this.save();
    },
    async toggle(role, name, on) {
      await option(role).click();
      await permission(name).click();
      assert.equal(await permission(name).locator("input").isChecked(), on, "The switch must show the new permission");
      await this.save();
    },
    async back() {
      await option("Back to roles").click();
      await option("Create role").waitFor();
    },
    async members(role, work) {
      await option(role).click();
      await option("Members").click();
      await work();
      await this.back();
    },
    give(role, name) {
      return this.members(role, async () => {
        await dialog.getByLabel("Add a member", {exact: true}).selectOption({label: name});
        await option("Add member").click();
        await option("Remove " + name).waitFor();
      });
    },
    take(role, name) {
      return this.members(role, async () => {
        await option("Remove " + name).click();
        await option("Remove " + name).waitFor({state: "hidden"});
      });
    },
    async remove(role) {
      await option(role).click();
      await option("Delete role").click();
      await option("Confirm deletion").click();
      await option("Create role").waitFor();
    },
    async raise(role, steps) {
      for (let step = 0; step < steps; step++) await option(`Move ${role} up`).click();
      await this.save();
    },
    async openRoom() {
      if (!await log.isVisible()) await client.room(room).click();
      await client.row(opening).waitFor();
    }
  };
}

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in", begun = Date.now();
  // The next stage, after saying how long the last one took.
  function enter(next) {
    console.log(`member-role-management: ${stage} passed in ${((Date.now() - begun) / 1000).toFixed(1)} s`);
    stage = next;
    begun = Date.now();
  }
  try {
    await verify();
  } catch (error) {
    const line = /member-role-management\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Role management, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n")[0]}`, {cause: error});
  }

  async function verify() {
    // The fixture reads, and creates the channel. It never changes a role.
    const second = await openSecond();
    await signIn({...first, operator: host, actor: "alice"});
    await signIn({...second, operator: host, actor: "bob"});
    const alice = screen(first, host), bob = screen(second, host), users = [alice, bob];
    const charlie = await host.openMember("charlie");
    const fixtureAuth = async actor => {
      const from = host.received.length;
      await actor.directory();
      const {authorization} = host.received.slice(from).findLast(row => row.via === "fixture owner" &&
        row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status)).headers;
      return authorization;
    };
    const direct = (authorization, path, method = "GET", body) => host.request("role probe", base + path, {
      method, headers: {authorization, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)
    });
    async function answer(response, status, label) {
      const text = await response.text();
      assert.equal(response.status, status, `${label} answered ${response.status} instead of ${status}`);
      return JSON.parse(text);
    }
    const stored = async () => {
      const config = await answer(await direct(await fixtureAuth(host.owner), "/roles"), 200, "Reading the stored roles");
      // The host may keep them in another order after a change that was undone.
      config.roles.sort((one, other) => other.position - one.position);
      for (const {roleIds} of config.assignments) roleIds.sort();
      config.assignments.sort((one, other) => one.member < other.member ? -1 : 1);
      host.rememberForumData(...config.roles.map(({id}) => id).filter(id => id !== "everyone"));
      return config;
    };
    const roleId = async name => (await stored()).roles.find(role => role.name === name)?.id;
    const change = (auth, [method, path, body]) => direct(auth, "/role-settings" + path, method, {...body, requestId: randomUUID()});
    const listed = async () => (await stored()).roles.map(({name}) => name);

    const {members} = await host.owner.directory();
    const person = id => members.find(member => member.id === id);
    const third = person(charlie.memberId), b = members.find(({id}) => ![host.owner.memberId, charlie.memberId].includes(id));
    assert.ok(members.length === 3 && third && b, "The host must have the owner and two members");
    const setup = async channel => {
      const result = await host.owner.change({action: "create", channel});
      assert.equal(result.state, "saved", "The fixture must create the channel");
      return result.channel;
    };
    const parent = await setup({name: category, type: "category", parent: null});
    const channel = await setup({name: room, type: "text", parent});
    host.rememberDirectory(await host.owner.directory());
    await host.messages(channel).post(opening);
    const messages = "/channels/" + channel + "/messages";
    const post = (auth, content) => direct(auth, messages, "POST", {content, nonce: randomUUID()});

    const mark = randomUUID();
    for (const view of users) {
      await view.wait(() => !!view.socket() && !!view.notice(0, "ready"), true, "Both profiles must have a live socket");
      await view.page.evaluate(value => { window.roleManagementDocument = value; }, mark);
      await view.page.clock.install();
    }
    const sockets = () => users.map(view => view.socket());
    let original = sockets();
    async function sameSockets() {
      assert.ok(original.every((socket, index) => socket && socket === users[index].socket()), "Nobody may have reconnected");
      for (const {page} of users) assert.equal(await page.evaluate(() => window.roleManagementDocument), mark, "No page may have reloaded");
    }

    // Who sees and who posts, on both screens and at the host. The owner always does both.
    let count = 0;
    async function access(label, [bobSees, bobPosts], [charlieSees, charliePosts]) {
      for (const [who, auth, sees, posts] of [["The member", bob.auth(), bobSees, bobPosts],
        ["The third member", await fixtureAuth(charlie), charlieSees, charliePosts]]) {
        const read = await direct(auth, messages);
        await answer(read, sees ? 200 : 403, `${label}: ${who} reading`);
        const content = `Fixture ranks post ${++count}`;
        await answer(await post(auth, content), posts ? 200 : 403, `${label}: ${who} posting`);
        const kept = (await host.messages(channel).history()).filter(message => message.content === content);
        assert.equal(kept.length, Number(posts), `${label}: the host must store only an accepted post`);
        for (const view of posts ? bobSees ? users : [alice] : []) {
          await view.openRoom();
          await view.client.row(content).last().waitFor();
        }
      }
      const seen = (await charlie.directory()).channels.find(({id}) => id === channel);
      assert.deepEqual([!!seen, !!seen?.canSend], [charlieSees, charliePosts], label + ": the third member's directory");
      for (const [view, sees, posts] of [[alice, true, true], [bob, bobSees, bobPosts]]) {
        await view.wait(() => view.client.room(room).count(), Number(sees), label + ": channel on screen");
        if (sees) {
          await view.openRoom();
          await view.wait(() => view.client.composer.count(), Number(posts), label + ": text box on screen");
        } else await view.wait(() => view.log.count(), 0, label + ": conversation on screen");
      }
    }
    async function rule(name, type, target, choices) {
      await alice.open("Channels");
      await alice.option(`Edit ${name}, ${type}`).click();
      await alice.option("Permissions").click();
      const targets = alice.dialog.getByRole("group", {name: "Roles and members"});
      await targets.waitFor();
      if (await button(targets, target).count()) await button(targets, target).click();
      else await alice.dialog.getByRole("combobox", {name: "Add a role or member", exact: true}).selectOption({label: target});
      for (const [permission, choice] of choices) {
        await alice.dialog.getByRole("group", {name: permission, exact: true}).getByRole("radio", {name: choice, exact: typeof choice === "string"}).check();
      }
      await alice.option("Save changes").click();
      const dirty = alice.dialog.getByRole("group", {name: "Unsaved changes"}), sure = alice.option("Hide it anyway");
      await alice.wait(async () => !await dirty.count() || !!await sure.count(), true, "The rule must save or ask");
      if (await sure.count()) await sure.click();
      await alice.close();
    }
    const allowWarden = () => rule(room, "Text", warden, [["View Channels", "Allow"]]);

    enter("owner creates, orders and gives roles");
    await access("Before any role", [true, true], [true, true]);
    assert.equal(await bob.menuOffersSettings(), false, "A member without roles must not be offered the settings");
    await alice.open("Roles");
    await alice.toggle("@everyone", "Send Messages", false);
    await alice.create(warden);
    await alice.toggle(warden, "Manage Roles", true);
    await alice.create(crown);
    assert.deepEqual(await alice.order(), [warden, crown, "@everyone"], "A new role must start at the bottom");
    await alice.raise(crown, 1);
    assert.deepEqual(await listed(), [crown, warden, "@everyone"], "The host must store the owner's order");
    await alice.give(crown, third.name);
    await alice.give(warden, b.name);
    await alice.close();
    await access("Everyone lost posting", [true, false], [true, false]);
    await alice.open("Roles");
    await alice.toggle(warden, "Send Messages", true);
    await alice.close();
    await access("Role grants posting", [true, true], [true, false]);
    await sameSockets();

    enter("member manages lower roles");
    await bob.open();
    await bob.option("Create role").waitFor();
    assert.equal(await bob.dialog.getByRole("navigation", {name: "Settings sections"}).count(), 0, "Manage Roles must open the Roles page only");
    await bob.create(runner);
    await bob.create(scout, ["Send Messages"]);
    await bob.raise(scout, 1);
    const ranks = [crown, warden, scout, runner, "@everyone"];
    assert.deepEqual(await bob.order(), ranks, "The member must see the new order");
    assert.deepEqual(await listed(), ranks, "The host must store the member's order");
    await bob.give(scout, third.name);
    await access("Member gave a role", [true, true], [true, true]);
    await bob.take(scout, third.name);
    await answer(await post(await fixtureAuth(charlie), "Fixture post after the role was taken"), 403, "Posting without the taken role");
    await bob.close();
    // Give it again from the member menu, which also shows what cannot be given or taken.
    const target = bob.page.locator(`[data-ic-member="${third.id}"]`), show = button(bob.page, "Show Member List");
    if (!await target.isVisible() && await show.isVisible()) await show.click();
    await target.click({button: "right"});
    await bob.page.getByRole("menuitem", {name: "Roles", exact: true}).hover();
    const entry = name => bob.page.getByRole("menuitemcheckbox", {name, exact: true});
    await entry(scout).waitFor();
    for (const [name, held, locked] of [[crown, true, true], [warden, false, true], [scout, false, false]]) {
      assert.deepEqual([await entry(name).getAttribute("aria-checked"), await entry(name).getAttribute("aria-disabled") === "true"],
        [String(held), locked], "The member menu must lock the roles that the member may not give or take");
    }
    await entry(scout).click();
    await bob.wait(async () => (await stored()).assignments.find(({member}) => member === third.id)?.roleIds.length, 2, "The menu must give the role");
    // Choosing a role keeps the menu open for the next one. A click outside closes it.
    const {x, y} = await bob.log.boundingBox();
    await bob.page.mouse.click(x + 5, y + 5);
    await bob.wait(() => bob.page.getByRole("menu").count(), 0, "The member menu must close");
    await alice.open("Roles");
    await alice.toggle(runner, "Ban Members", true);
    await alice.close();

    enter("limits on the member's screen");
    await bob.open();
    await bob.option("Create role").waitFor();
    const stuck = async name => await bob.option(name).getAttribute("aria-disabled") === "true";
    for (const name of [`Move ${crown} down`, `Move ${warden} up`, `Move ${warden} down`, `Move ${scout} up`]) {
      assert.ok(await stuck(name), "Roles at or above the member's own must not be offered to move");
    }
    assert.equal(await stuck(`Move ${scout} down`), false, "A lower role must be offered to move");
    assert.equal(await bob.dialog.getByRole("button", {name: /^Move @everyone/}).count(), 0, "@everyone must not be offered to move");
    const switches = () => bob.dialog.locator("label.vc-form-switch-wrapper input");
    for (const name of [crown, warden]) {
      await bob.option(name).click();
      assert.equal(await bob.roleName.inputValue(), name, "The page must show the chosen role");
      assert.equal(await bob.roleName.isEditable(), false, "A role at or above the member's own must not be editable");
      const states = await switches().evaluateAll(inputs => inputs.map(input => input.disabled));
      assert.ok(states.length > 10 && states.every(Boolean), "Its switches must all be locked");
      assert.equal(await bob.option("Delete role").count(), 0, "It must not be offered for deletion");
      await bob.option("Members").click();
      await bob.dialog.getByRole("list", {name: "Assigned members"}).waitFor();
      assert.equal(await bob.dialog.getByLabel("Add a member", {exact: true}).count() +
        await bob.dialog.getByRole("button", {name: /^Remove /}).count(), 0, "It must not be offered to give or take");
      await bob.back();
    }
    const locks = async expected => {
      for (const [name, locked] of expected) {
        assert.equal(await bob.permission(name).locator("input").isDisabled(), locked, name + " must be locked only if the member lacks it");
      }
    };
    const lacking = [["Ban Members", true], ["Administrator", true], ["Manage Channels", true], ["Send Messages", false], ["Manage Roles", false]];
    for (const name of [runner, "@everyone"]) {
      await bob.option(name).click();
      await locks(lacking);
      if (name === "@everyone") assert.equal(await bob.option("Delete role").count(), 0, "@everyone must not be offered for deletion");
      await bob.back();
    }
    await bob.option("Create role").click();
    await locks(lacking);
    await bob.option("Reset").click();
    await bob.close();

    enter("limits at the host");
    const before = await stored();
    const at = name => before.roles.find(role => role.name === name);
    const [top, own, low, lowest] = [crown, warden, scout, runner].map(at);
    const rename = role => ["PATCH", "/" + role.id, {from: {name: role.name}, to: {name: "Fixture Renamed"}}];
    const bits = (role, bit) => ["PATCH", "/" + role.id, {from: {permissions: role.permissions}, to: {permissions: String(BigInt(role.permissions) ^ bit)}}];
    const back = ([method, path, {from, to}]) => [method, path, {from: to, to: from}];
    const place = (...to) => ["PUT", "/order", {from: [top, own, low, lowest].map(({id}) => id), to: to.map(({id}) => id)}];
    const hold = (member, role, give) => ["PUT", "/members/" + member.id, {generation: member.generation, role: role.id, give}];
    const make = permissions => ["POST", "", {name: "Fixture Extra", color: null, hoist: false, permissions: String(permissions)}];
    // Each kind of request is accepted for a lower role first, so a refusal below is about rank or permission.
    async function allowed(request) {
      // Ten changes in ten seconds are accepted, and the page has just made some.
      for (let tries = 0; ; tries++) {
        const response = await change(bob.auth(), request);
        if (response.status !== 429 || tries === 12) return answer(response, 200, `Allowed ${request[0]} ${request[1].split("/")[1] ?? ""}`);
        await response.body?.cancel();
        await delay(1000);
      }
    }
    for (const request of [rename(low), bits(low, send), place(top, own, lowest, low)]) {
      await allowed(request);
      await allowed(back(request));
    }
    const {role: extra} = await allowed(make(send));
    host.rememberForumData(extra.id);
    await allowed(["DELETE", "/" + extra.id]);
    await allowed(hold(third, lowest, true));
    await allowed(hold(third, lowest, false));
    const unchanged = await stored();
    // A role that came and went leaves a gap in the positions. Only their order counts.
    const ordered = ({roles, assignments, channels}) => ({roles: roles.map(role => ({...role, position: undefined})), assignments, channels});
    assert.deepEqual(ordered(unchanged), ordered(before), "The accepted changes must have been undone");
    const everyone = at("@everyone");
    const refused = {
      "rename a higher role": rename(top), "rename the own role": rename(own), "rename @everyone": rename(everyone),
      "change a higher role's permissions": bits(top, send), "change the own role's permissions": bits(own, send),
      "delete a higher role": ["DELETE", "/" + top.id], "delete the own role": ["DELETE", "/" + own.id], "delete @everyone": ["DELETE", "/everyone"],
      "give oneself a higher role": hold(b, top, true), "give the own role": hold(third, own, true),
      "take a higher role": hold(third, top, false), "take the own role": hold(b, own, false), "give @everyone": hold(third, everyone, true),
      "create a role with a missing permission": make(ban), "add a missing permission": bits(low, ban),
      "remove a missing permission": bits(lowest, ban), "give @everyone a missing permission": bits(everyone, ban),
      "make an administrator": bits(low, 1n << 3n),
      "move a role above the own": place(top, low, own, lowest), "move the own role up": place(own, top, low, lowest),
      "move a role to the top": place(lowest, top, own, low)
    };
    const refuseAll = async (auth, requests) => {
      for (const [label, request] of Object.entries(requests)) {
        await answer(await change(auth, request), 403, "Trying to " + label);
        assert.deepEqual(await stored(), unchanged, `Trying to ${label} must leave the stored roles as they are`);
      }
    };
    await refuseAll(bob.auth(), refused);
    // The gateway already turns away an order that names @everyone.
    const [method, path, {from, to}] = place(top, own, low, lowest);
    await answer(await change(bob.auth(), [method, path, {from: [...from, "everyone"], to: ["everyone", ...to]}]), 422, "Moving @everyone");
    const outsider = await fixtureAuth(charlie);
    await answer(await direct(outsider, "/role-settings"), 403, "Reading the role settings without Manage Roles");
    await refuseAll(outsider, {"create a role without Manage Roles": make(0n), "take a role without Manage Roles": hold(third, low, false)});
    assert.deepEqual(await stored(), unchanged, "Refused requests must leave the stored roles as they are");

    enter("inheritance");
    await access("Roles only", [true, true], [true, true]);
    await rule(category, "Category", "@everyone", [["View Channels", "Deny"]]);
    await access("Category hides from everyone", [false, false], [false, false]);
    await rule(category, "Category", warden, [["View Channels", "Allow"]]);
    await access("Category shows to a role", [true, true], [false, false]);
    await rule(room, "Text", warden, [["Send Messages", "Deny"]]);
    await access("Channel takes posting from a role", [true, false], [false, false]);
    await rule(room, "Text", b.name, [["Send Messages", "Allow"]]);
    await access("Channel lets a member post", [true, true], [false, false]);
    await rule(room, "Text", third.name, [["View Channels", "Allow"], ["Send Messages", "Deny"]]);
    await access("Channel shows to a member without posting", [true, true], [true, false]);
    await rule(room, "Text", b.name, [["Send Messages", /^Default /]]);
    await access("Member rule removed", [true, false], [true, false]);
    await rule(room, "Text", warden, [["Send Messages", /^Default /]]);
    await access("Role rule removed", [true, true], [true, false]);
    await sameSockets();

    // The member types in the channel, with the Roles page open, while the owner takes a right away on screen.
    async function revoke(label, act, {sees = false, edits = false, outage = false} = {}) {
      enter(label);
      const {socket, faults} = bob, draft = "Fixture unsent draft " + ++count;
      await bob.openRoom();
      await bob.client.composer.click();
      // The client brings an unsent text back together with the right to post.
      await bob.client.composer.press("Control+a");
      await bob.page.keyboard.type(draft);
      assert.equal((await bob.client.composer.innerText()).trim(), draft, "The member must be typing in the channel");
      await bob.open();
      await bob.option("Create role").waitFor();
      await alice.open("Roles");
      await alice.option("Create role").waitFor();
      const old = socket();
      assert.ok(old, "The member must start connected");
      let from = host.events.length;
      const refusals = async () => {
        const auth = bob.auth();
        await answer(await post(auth, "Fixture refused post " + ++count), 403, "The next post");
        await answer(await direct(auth, messages), sees ? 200 : 403, "The next read");
        if (edits) await answer(await direct(auth, "/role-settings"), 200, "The next look at the roles");
        else await answer(await change(auth, make(0n)), 403, "The next new role");
      };
      const requests = host.received.length;
      try {
        if (outage) {
          await bob.page.clock.pauseAt(await bob.page.evaluate(() => Date.now() + 1000));
          faults.holdLiveUpgrade = true;
          old.terminate();
          await bob.wait(() => old.readyState, old.CLOSED, "The member must be disconnected");
        }
        await act();
        await refusals();
        assert.ok(host.received.slice(requests).some(row => row.via === alice.via && row.path.startsWith(base + "/role-settings") &&
          row.method !== "GET" && row.status === 200), "The owner's own client must have made the change");
        if (outage) {
          assert.equal((await bob.client.composer.innerText()).trim(), draft, "The disconnected member must not know of the change yet");
          assert.equal(await bob.option("Create role").count(), 1, "The disconnected member's Roles page must still be open");
          from = host.events.length;
          host.desktopSockets(bob.via).forEach(wire => wire.terminate());
          faults.holdLiveUpgrade = false;
          await bob.wait(() => !!socket() && socket() !== old && !!bob.notice(from, "ready"), true, "The member must reconnect");
        } else assert.ok(bob.notice(from, "event", "update"), "The change must be announced over the live socket");
      } finally {
        if (outage) {
          faults.holdLiveUpgrade = false;
          await bob.page.clock.resume();
        }
      }
      // While the socket works, the next read by timer is minutes away.
      const soon = 8000;
      await bob.wait(() => bob.client.composer.count(), 0, "The text box must go", soon);
      await bob.wait(() => bob.client.room(room).count(), Number(sees), "The channel list must follow", soon);
      await bob.wait(() => bob.log.count(), Number(sees), "The conversation must follow", soon);
      await bob.wait(() => bob.option("Create role").count(), Number(edits), "The Roles page must follow", soon);
      const absent = [draft, ...sees ? [] : [channel, room, category, opening]];
      await bob.wait(async () => (await memberPageState(bob.page, {absent})).hasData, false, "Nothing lost may stay on the page", soon);
      if (outage) original = sockets();
      await sameSockets();
      if (await bob.dialog.count()) await bob.close();
      if (!edits) assert.equal(await bob.menuOffersSettings(), false, "The settings must not be offered any more");
      await alice.close();
      await refusals();
    }
    async function restore(work) {
      await alice.open("Roles");
      await work();
      await alice.close();
      await access("Rights are back", [true, true], [true, false]);
    }
    async function newWarden() {
      await alice.create(warden, ["Manage Roles", "Send Messages"]);
      await alice.raise(warden, 2);
      await alice.give(warden, b.name);
      await alice.close();
      await allowWarden();
      await alice.open("Roles");
    }
    for (const outage of [false, true]) {
      const when = outage ? " while disconnected" : " live";
      await revoke("posting taken from the role" + when, () => alice.toggle(warden, "Send Messages", false), {sees: true, edits: true, outage});
      await restore(() => alice.toggle(warden, "Send Messages", true));
      await revoke("role taken from the member" + when, () => alice.take(warden, b.name), {outage});
      await restore(() => alice.give(warden, b.name));
      await revoke("role deleted" + when, () => alice.remove(warden), {outage});
      assert.equal(await roleId(warden), undefined, "The host must have deleted the role");
      if (!outage) await restore(newWarden);
    }

    enter("restart");
    const kept = await stored(), previous = users.map(view => view.auth());
    await host.restart();
    assert.deepEqual(await stored(), kept, "The roles, their holders and all rules must survive the restart");
    for (const [index, view] of users.entries()) {
      await answer(await direct(previous[index], "/directory"), 401, "A session from before the restart");
      const again = button(view.page, "Check again"), join = button(view.page, "Sign in to join");
      await again.or(join).first().waitFor();
      if (await again.isVisible()) await again.click();
      await approveSignIn({...[first, second][index], operator: host, actor: ["alice", "bob"][index], index: 0});
      await view.client.room("general").waitFor();
      await view.wait(() => !!view.socket() && view.auth() !== previous[index], true, "Both must have a new session and a live socket");
    }
    original = sockets();
    await bob.wait(() => bob.client.room(room).count(), 0, "The lost channel must stay away after the restart");
    assert.equal(await bob.menuOffersSettings(), false, "The lost settings must stay away after the restart");
    await answer(await direct(bob.auth(), messages), 403, "Reading after the restart");
    await answer(await post(bob.auth(), "Fixture refused post after restart"), 403, "Posting after the restart");
    await answer(await change(bob.auth(), make(0n)), 403, "A new role after the restart");
    await alice.openRoom();
    await alice.open("Roles");
    await alice.wait(() => alice.order(), [crown, scout, runner, "@everyone"], "The owner must see the kept order");
    await newWarden();
    await alice.close();
    await bob.openRoom();
    await answer(await post(bob.auth(), "Fixture post with the new role"), 200, "Posting with the new role");
    await answer(await change(bob.auth(), rename(top)), 403, "Renaming a higher role after the restart");
    await answer(await change(bob.auth(), hold(b, top, true)), 403, "Giving oneself a higher role after the restart");
    await sameSockets();
    await revoke("role taken after the restart", () => alice.take(warden, b.name));
    enter("who made the changes");
    const writes = host.received.filter(({method, path}) => method !== "GET" && /\/role(?:s|-settings)(?:\/|$)/.test(path));
    assert.ok(writes.length && writes.every(({via}) => via !== "fixture owner"), "The fixture must not have changed a role");
  }
}
