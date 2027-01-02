/* global window -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {discordScreen} from "./discord-screen.mjs";
import {startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {signIn} from "./sign-in.mjs";

export const operator = startMemberOperator;
export const title = "Signed-in roles and permission overrides in Vesktop Server Settings";
export const limit = 300_000;

const base = "/v1/communities/" + acceptanceTarget.id;
const category = "Fixture role category", room = "fixture-role-room";
const view = 1n << 10n, send = 1n << 11n, history = 1n << 16n, manageRoles = 1n << 28n;
const reader = view | history;
const post = "Fixture role room history";
const button = (scope, name) => scope.getByRole("button", {name, exact: true});
const role = (id, name, position, color, permissions) => ({id, name, position, color, hoist: true, permissions: String(permissions)});
const ownerRole = role("fixture-owner", "Fixture Amber", 2, "#ab6209", 0n);
const memberRole = role("fixture-member", "Fixture Blue", 1, "#235cc7", manageRoles | send);
const otherRole = {...role("fixture-other", "Fixture Other", 4, null, 0n), hoist: false};
const rule = (type, id, allow, deny) => ({type, id, allow: String(allow), deny: String(deny)});

export async function run({operators: [host], openSecond, ...first}) {
  const {owner} = host;
  const second = await openSecond();
  await signIn({...first, operator: host, actor: "alice"});
  await signIn({...second, operator: host, actor: "bob"});
  const screens = [first, second];
  const {client: admin} = first, {client: member} = second;
  const via = screen => screen.bridge.via;
  const bearer = name => host.received.findLast(row => row.via === name && row.method === "GET" &&
    row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization;
  await owner.directory();
  for (const name of [via(first), via(second), "fixture owner"]) assert.ok(bearer(name), "Every actor must have a signed-in session");
  const direct = (actor, path, method = "GET", body) => host.request("role assertion", base + path, {
    method, headers: {authorization: bearer(actor), "content-type": "application/json"}, body: body && JSON.stringify(body)
  });
  async function result(response, expected, label) {
    const matching = response.status === expected;
    if (!matching || expected >= 400) await response.body?.cancel();
    assert.ok(matching, label);
    if (expected < 400) return response.json();
  }
  const readRoles = async () => result(await direct("fixture owner", "/roles"), 200, "The fixture owner must read roles");
  const roleWrite = async (change, actor = "fixture owner") => {
    const {revision, roles, assignments, channels} = await readRoles();
    const next = {revision, roles, assignments, channels};
    change(next);
    return direct(actor, "/roles", "PUT", next);
  };
  const replace = async change => result(await roleWrite(change), 200, "The fixture owner must save roles");
  const settings = admin.page.getByRole("dialog").filter({hasText: "Server settings"});
  const option = name => button(settings, name);
  async function openSettings() {
    await admin.pin().click({button: "right"});
    await admin.choose("Server Settings");
    await option("Channels").click();
  }
  async function closeSettings() {
    await settings.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
    await admin.page.keyboard.press("Escape");
    await settings.waitFor({state: "hidden"});
  }
  await admin.pin().click({button: "right"});
  await admin.choose("Server Settings");
  await option("Roles").click();
  await option("Create role").click();
  const roleName = settings.getByRole("textbox", {name: "Role name", exact: true});
  await roleName.fill("Temporary role editor check");
  await option("Save changes").click();
  await option("Temporary role editor check").click();
  await roleName.fill("Renamed role editor check");
  await option("Save changes").click();
  await option("Renamed role editor check").click();
  await option("Delete role").click();
  await option("Confirm deletion").click();
  await option("Create role").waitFor();
  await closeSettings();

  async function create(name, type, parent) {
    await openSettings();
    await option("Create channel or category").click();
    await settings.getByRole("combobox", {name: /^Type/}).selectOption(type)
      .catch(() => { throw new Error("Channel creation must offer the requested type"); });
    await settings.getByLabel("Name", {exact: true}).fill(name);
    if (parent) await settings.getByRole("combobox", {name: "Category", exact: true}).selectOption(parent)
      .catch(() => { throw new Error("Channel creation must offer the new category"); });
    await option(type === "category" ? "Create category" : "Create channel").click();
    await closeSettings();
    const {categories, channels} = host.rememberDirectory(await owner.directory());
    const created = [...categories, ...channels].find(row => row.name === name);
    assert.ok(created, "The owner must be able to set up the permission fixture in Settings");
    return created.id;
  }
  const parent = await create(category, "category");
  const channel = await create(room, "text", parent);
  const messages = "/channels/" + channel + "/messages";
  await host.messages(channel).post(post);
  const {members} = await owner.directory();
  const bob = members.find(({id}) => id !== owner.memberId);
  const alice = members.find(({id}) => id === owner.memberId);
  assert.ok(members.length === 2 && Number.isSafeInteger(alice?.generation) && Number.isSafeInteger(bob?.generation),
    "The host must have exactly two active membership generations");
  const assign = ({id: member, generation}, roleIds) => ({member, generation, roleIds});
  const assignments = [assign(alice, [ownerRole.id]), assign(bob, [memberRole.id, otherRole.id])];
  const everyone = (config, bits) => {
    config.roles.find(({id}) => id === "everyone").permissions = String(bits);
  };
  const watchedSocket = screen => host.desktopSockets(via(screen)).find(socket => socket.readyState === socket.OPEN);
  const notice = (screen, from, op, kind) => host.events.slice(from).find(event =>
    event.via === via(screen) && event.op === op && (!kind || event.kind === kind));
  const ready = (screen, from = 0, old) => screen.client.eventually(() =>
    !!watchedSocket(screen) && watchedSocket(screen) !== old && !!notice(screen, from, "ready"), true, "Both screens must establish live delivery");
  const mark = randomUUID();
  for (const screen of screens) {
    await ready(screen);
    await screen.client.page.evaluate(value => { window.memberRolesDocument = value; }, mark);
    await screen.client.page.clock.install();
  }
  const directoryRead = screen => row => row.via === via(screen) && row.method === "GET" && row.path.split("?")[0] === base + "/directory";
  async function liveChange(change, check, probe = () => undefined, revocation) {
    const sockets = screens.map(watchedSocket);
    let observed;
    try {
      for (const {client: {page}} of screens) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      await Promise.all(screens.map(({client}) => client.page.clock.runFor(2000)));
      const from = host.events.length, started = Date.now();
      await replace(change);
      observed = await probe();
      await Promise.all(screens.map(async screen => {
        const {client} = screen;
        await client.eventually(() => !!notice(screen, from, "event", "update"), true,
          "The owner fixture's role change must invalidate both live catalogs");
        const after = notice(screen, from, "event", "update").sequence;
        const fresh = await result(await direct(via(screen), "/directory?roleIds=true&threadRights=true"), 200, "The changed directory must be readable");
        assert.ok(fresh.digests, "The full directory must have digests");
        // The client waits up to two seconds of its own time before it reads. Only the steps of its clock
        // count here, because each of them also costs the machine time that no member waits for.
        const followed = () => host.received.filter(directoryRead(screen)).some(row =>
          row.answered > after && row.status === 200 && row.directoryDigests === fresh.digests);
        for (let passed = 0; passed < 2500 && !followed(); passed += 100) {
          await client.page.clock.runFor(100);
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        await client.eventually(followed, true, "A directory answer after the role notice must match the changed directory", 1000);
      }));
      if (revocation) {
        await revocation.check(observed);
        console.log(`member-roles: rendered ${revocation.label} on both screens in ${Date.now() - started} ms with renderer clocks paused`);
      }
    } finally {
      await Promise.all(screens.map(({client}) => client.page.clock.resume()));
    }
    await check(observed);
    assert.ok(screens.every((screen, index) => sockets[index] && watchedSocket(screen) === sockets[index]),
      "Connected role changes must apply over the original sockets");
  }
  async function editRules(name, type, target, changes) {
    await openSettings();
    await option(`Edit ${name}, ${type}`).click();
    await option("Permissions").click();
    if (target !== "role:everyone") {
      await settings.getByRole("combobox", {name: "Add a role or member", exact: true}).selectOption(target)
        .catch(() => { throw new Error("The Permissions page must offer the fixture role or member"); });
    }
    for (const [permission, choice] of changes) {
      await settings.getByRole("group", {name: permission, exact: true}).getByRole("radio", {name: choice, exact: true}).check();
    }
    await option("Save changes").click();
    const confirmation = option("Hide it anyway");
    const dirty = settings.getByRole("group", {name: "Unsaved changes"});
    // The confirmation can be shown after the save is requested.
    await admin.eventually(async () => !await dirty.isVisible() || await confirmation.isVisible(), true, "The override edit must save or ask for confirmation");
    if (await confirmation.isVisible()) await confirmation.click();
    await closeSettings();
  }
  const log = client => client.page.getByRole("log", {name: "Messages in " + room, exact: true});
  const openRoom = async client => {
    if (!await log(client).isVisible()) await client.room(room).click();
    await client.row(post).waitFor();
  };
  async function screenAccess(client, readable, writable, label, absent = []) {
    const expected = ["general", "arcade-fixture", ...(client === admin ? [host.hiddenName] : []), ...(readable ? [room] : [])].sort();
    await client.eventually(async () => (await client.rooms()).sort(), expected, label + " channel list");
    if (readable) {
      await openRoom(client);
      await client.eventually(() => client.composer.count(), Number(writable), label + " composer");
      await client.row(post).getByRole("article").click({button: "right"});
      const actions = writable ? ["Reply", "Copy Text", "Copy Message ID"] : ["Copy Text", "Copy Message ID"];
      // The roles here never give the member Add Reactions. member-reactions checks somebody who has it.
      if (client === admin) {
        actions.unshift("Add Reaction", "Edit Message");
        actions.splice(-1, 0, "Delete Message");
        actions.push("Pin Message");
      }
      // Nor do they give the member the rights for threads, which the owner always has.
      if (client === admin) actions.splice(actions.indexOf("Copy Text"), 0, "Create Thread");
      assert.ok(JSON.stringify(await client.menuItems()) === JSON.stringify(actions), "Role message menu disagreed with the fixture");
      await client.closeMenu();
    } else {
      await client.eventually(() => log(client).count(), 0, label + " conversation");
    }
    await client.eventually(async () => (await memberPageState(client.page, {absent})).hasData,
      false, "Role screen cleanup disagreed with the fixture", 5000);
    assert.ok(await client.page.evaluate(value => window.memberRolesDocument === value, mark), "Role changes must apply without a reload");
  }
  async function hostAccess(readable, writable, label, draft) {
    const before = await host.messages(channel).history();
    const actor = via(second);
    const read = await result(await direct(actor, messages), readable ? 200 : 403, "Role history result disagreed with the fixture");
    if (readable) assert.deepEqual(read.messages.map(({id, content}) => [id, content]), before.map(({id, content}) => [id, content]),
      "Both member and owner must read the complete channel history");
    const content = "Fixture direct post " + label;
    await result(await direct(actor, messages, "POST", {content, nonce: randomUUID()}), writable ? 200 : 403,
      "Role posting result disagreed with the fixture");
    const after = await host.messages(channel).history();
    if (writable) {
      assert.deepEqual(after.map(({content}) => content), [...before.map(({content}) => content), content], "The accepted post must be stored once");
      assert.equal(after.at(-1).authorId, bob.id, "The member session must author the accepted post");
    } else {
      assert.ok(JSON.stringify(after) === JSON.stringify(before), "Role post storage disagreed with the fixture");
    }
    return readable ? [draft] : [channel, room, category, draft, ...after.flatMap(({id, content}) => [id, content])];
  }
  async function screenPair(readable, writable, label, absent) {
    await screenAccess(member, readable, writable, label, absent);
    await screenAccess(admin, true, true, label + " owner");
  }
  async function hiddenControls(absent) {
    const fallback = '.ic-community [role="region"][aria-label="general (channel)"]';
    const permitted = [".ic-channel", ".ic-community .ic-members", fallback, `${fallback} :is(.ic-composer, .ic-message, [role=log])`];
    const extra = [".ic-community :is([role=region], [role=log])", ".ic-message-menu", '[aria-label="Send message"]', '[aria-label="Attach files"], [aria-label="More message options"]'];
    const state = () => memberPageState(member.page, {absent, permitted, extra});
    await member.eventually(async () => (await state()).controls, 0,
      "Channel revocation must clear the transcript, composer and channel controls from the page", 2000);
    await member.eventually(async () => (await state()).hasData, false, "Role screen cleanup disagreed with the fixture", 2000);
  }
  const checkAccess = async (readable, writable, label) =>
    screenPair(readable, writable, label, await hostAccess(readable, writable, label));
  function liveAccess(change, readable, writable, label, draft) {
    async function revoked(absent) {
      if (readable) {
        await member.eventually(() => member.composer.count(), 0,
          "Posting revocation must clear the composer while renderer timers are paused", 2000);
        await log(member).waitFor({timeout: 2000});
        await member.eventually(async () => (await memberPageState(member.page, {absent})).hasData, false,
          "Posting revocation must remove the typed draft from the page", 2000);
      } else await hiddenControls(absent);
      await admin.eventually(() => admin.composer.count(), 1, "The owner must keep posting access during revocation", 2000);
      await log(admin).waitFor({timeout: 2000});
    }
    return liveChange(change, absent => screenPair(readable, writable, label, absent),
      () => hostAccess(readable, writable, label, draft), draft && {label, check: revoked});
  }

  const grantName = "Manage Roles assignment check";
  const originalSockets = screens.map(watchedSocket);
  await admin.pin().click({button: "right"});
  await admin.choose("Server Settings");
  await option("Roles").click();
  await option("Create role").click();
  await roleName.fill(grantName);
  await settings.locator("label.vc-form-switch-wrapper").filter({hasText: "Manage Roles"}).click();
  await option("Save changes").click();
  await option(grantName).click();
  await option("Members").click();
  await settings.getByLabel("Add a member", {exact: true}).selectOption({label: bob.name});
  await option("Add member").click();
  const removeGrant = settings.getByRole("button", {name: "Remove " + bob.name, exact: true});
  await removeGrant.waitFor();
  const rolesDialog = member.page.getByRole("dialog").filter({hasText: "Server settings"});
  await member.eventually(async () => {
    await member.pin().click({button: "right"});
    // Reads the menu only once it is open.
    const offered = (await member.menuItems()).includes("Server Settings");
    if (offered) await member.choose("Server Settings");
    else await member.closeMenu();
    return offered;
  }, true, "An open member gains Manage Roles after the owner assigns it");
  await button(rolesDialog, "Create role").waitFor();
  await removeGrant.click();
  await removeGrant.waitFor({state: "hidden"});
  await button(rolesDialog, "Create role").waitFor({state: "hidden"});
  assert.ok(originalSockets.every((socket, index) => socket && socket === watchedSocket(screens[index])),
    "Grant and removal must update both signed-in clients without reconnecting");
  await member.page.keyboard.press("Escape");
  await option("Role settings").click();
  await option("Delete role").click();
  await option("Confirm deletion").click();
  await closeSettings();
  console.log("member-roles: owner assigned and removed Manage Roles on screen over the original sockets");

  await liveAccess(config => {
    everyone(config, reader | send);
    config.roles.push(ownerRole, {...memberRole, permissions: String(manageRoles)}, otherRole);
    config.assignments = assignments;
  }, true, true, "Everyone grant");
  await liveAccess(config => everyone(config, reader), true, false, "Everyone grant removed");
  await liveAccess(config => { config.roles = config.roles.map(row => row.id === memberRole.id ? memberRole : row); },
    true, true, "Assigned role grant");

  await editRules(category, "Category", "role:everyone", [["View Channels", "Deny"], ["Send Messages", "Deny"]]);
  const categoryRule = rule("role", "everyone", 0n, view | send);
  async function rulesAre(synced, rules) {
    const current = await owner.permissions(channel);
    const sorted = entries => entries.slice().sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual([current.synced, sorted(current.rules)], [synced, sorted(rules)], "The host must store the full set of effective rules");
  }
  await rulesAre(true, [categoryRule]);
  await checkAccess(false, false, "Category deny");
  await editRules(room, "Text", "role:" + memberRole.id, [["View Channels", "Allow"], ["Send Messages", "Allow"]]);
  const roleAllow = rule("role", memberRole.id, view | send, 0n);
  await rulesAre(false, [categoryRule, roleAllow]);
  await checkAccess(true, true, "Channel role allow over everyone deny");
  await editRules(room, "Text", "role:" + otherRole.id, [["View Channels", "Deny"]]);
  const higherDeny = rule("role", otherRole.id, 0n, view);
  await rulesAre(false, [categoryRule, roleAllow, higherDeny]);
  await checkAccess(true, true, "Channel role allow over higher role deny");
  await editRules(room, "Text", "member:" + bob.id, [["Send Messages", "Deny"]]);
  await rulesAre(false, [categoryRule, roleAllow, higherDeny, rule("member", bob.id, 0n, send)]);
  await checkAccess(true, false, "Member deny");
  await openSettings();
  await option(`Edit ${room}, Text`).click();
  await option("Permissions").click();
  const target = settings.getByRole("group", {name: "Roles and members"});
  const sendRule = settings.getByRole("group", {name: "Send Messages", exact: true});
  for (const name of ["@everyone", memberRole.name, bob.name]) {
    await button(target, name).click();
    await sendRule.getByRole("radio", {name: /^Default /}).check();
  }
  await option("Save changes").click();
  await closeSettings();
  await rulesAre(false, [rule("role", "everyone", 0n, view), rule("role", memberRole.id, view, 0n), higherDeny]);
  await checkAccess(true, true, "Member rule removed");

  // Manage Roles opens the scoped editor. The member's highest role is Fixture Other, so only roles below it can be edited.
  await member.pin().click({button: "right"});
  await member.choose("Server Settings");
  const memberSettings = member.page.getByRole("dialog").filter({hasText: "Server settings"});
  await button(memberSettings, "Create role").waitFor();
  for (const [name, editable] of [[otherRole.name, false], [memberRole.name, true]]) {
    await memberSettings.getByRole("button", {name: new RegExp("^" + name)}).click();
    const roleField = memberSettings.getByRole("textbox", {name: "Role name", exact: true});
    assert.equal(await roleField.inputValue(), name, "The editor must open the chosen role");
    assert.equal(await roleField.isEditable(), editable, "Only roles below the member's highest role can be edited");
    await button(memberSettings, "Back to roles").click();
  }
  await member.page.keyboard.press("Escape");
  await memberSettings.waitFor({state: "hidden"});

  // Full replacement still requires the owner.
  const stored = await readRoles();
  await result(await roleWrite(config => { config.roles.find(({id}) => id === memberRole.id).name = "Fixture Rename"; }, via(second)),
    403, "Role replacement result disagreed with the fixture");
  assert.ok(JSON.stringify(await readRoles()) === JSON.stringify(stored), "Role replacement storage disagreed with the fixture");

  function rosterRows(page) {
    const names = page.locator('.ic-members :is([class*="membersGroup_"], bdi[class*="username_"])');
    return () => names.evaluateAll(items => items.map(item => [
      item.innerText.trim().replace(/^.+?, \d+ members?\s+/, "").replace(/\s*[—–]\s*/g, " — ").replace(/\s+/g, " "),
      item.querySelector("[style]")?.style.color ?? ""
    ]));
  }
  async function roster(order, color) {
    for (const screen of screens) {
      const {client, client: {page}} = screen;
      const show = button(page, "Show Member List");
      if (await show.isVisible()) await show.click();
      const groups = [[ownerRole.name, alice.name, "rgb(171, 98, 9)"], [memberRole.name, bob.name, color]];
      await client.eventually(rosterRows(page), order.flatMap(index => [[groups[index][0] + " — 1", ""], groups[index].slice(1)]),
        "Both member lists must show the complete role order and name colors");
    }
  }
  await roster([0, 1], "rgb(35, 92, 199)");
  await liveChange(config => {
    config.roles = config.roles.map(row => row.id === memberRole.id ? {...row, position: 3, color: "#702ca8"} : row);
  }, () => roster([1, 0], "rgb(112, 44, 168)"));

  async function typing(label) {
    await openRoom(member);
    const draft = "Fixture unsent " + label;
    await member.composer.click();
    await member.composer.press("Control+a");
    await member.page.keyboard.type(draft);
    assert.equal(await member.composer.innerText(), draft, "The member must be typing in the affected channel");
    return draft;
  }
  const restore = async () => {
    await liveChange(config => {
      config.roles = [...config.roles.filter(({id}) => id !== memberRole.id), memberRole];
      config.assignments = assignments;
      const rules = config.channels.find(({id}) => id === channel).overwrites;
      if (!rules.some(({id}) => id === memberRole.id)) rules.push({type: "role", id: memberRole.id, allow: String(view), deny: "0"});
    }, () => screenAccess(member, true, true, "Role restored"));
  };
  const unassign = config => { config.assignments.find(({member}) => member === bob.id).roleIds = [otherRole.id]; };
  const revokeSend = config => { config.roles.find(({id}) => id === memberRole.id).permissions = String(manageRoles); };
  const removeRole = config => {
    unassign(config);
    config.roles = config.roles.filter(({id}) => id !== memberRole.id);
    const edited = config.channels.find(({id}) => id === channel);
    edited.overwrites = edited.overwrites.filter(({id}) => id !== memberRole.id);
  };
  const revocations = [["Assignment removed", unassign, false], ["Role permission removed", revokeSend, true],
    ["Role deleted", removeRole, false]];
  for (const [label, change, readable] of revocations) {
    const draft = await typing(label);
    await liveAccess(change, readable, false, label, draft);
    await restore();
  }

  for (const [action, change, readable] of revocations) {
    const label = action + " during outage", draft = await typing(label);
    const old = watchedSocket(second);
    assert.ok(old, "The outage must start with a live member socket");
    await member.page.clock.pauseAt(await member.page.evaluate(() => Date.now() + 1000));
    second.bridge.faults.holdLiveUpgrade = true;
    let absent, from;
    try {
      old.terminate();
      await member.eventually(() => old.readyState, old.CLOSED, "The member must be disconnected before the role change");
      await replace(change);
      absent = await hostAccess(readable, false, label, draft);
      assert.equal(await member.composer.innerText(), draft, "The disconnected member must still have its draft before reconnect");
      from = host.events.length;
      // Held attempts may have reached the host but never finished the client upgrade.
      host.desktopSockets(via(second)).forEach(socket => socket.terminate());
      second.bridge.faults.holdLiveUpgrade = false;
      await ready(second, from, old);
    } finally {
      second.bridge.faults.holdLiveUpgrade = false;
      await member.page.clock.resume();
    }
    await member.eventually(() => host.received.slice(notice(second, from, "ready").requests).some(row =>
      row.via === via(second) && row.path.split("?")[0] === base + "/directory" && row.status === 200), true,
    "Reconnect must read the changed directory");
    if (!readable) await hiddenControls(absent);
    await screenPair(readable, false, label, absent);
    await restore();
  }

  const secondCategory = await create("Fixture second category", "category");
  await create("fixture-second-room", "text", secondCategory);
  for (const [i, screen] of screens.entries()) {
    await openRoom(screen.client);
    const show = button(screen.client.page, "Show Member List");
    if (await show.isVisible()) await show.click();
    const discordApi = await discordScreen(host, screen.client, via(screen));
    await discordApi.sidebar(i === 1);
    await discordApi.roster(rosterRows(screen.client.page), i === 1);
  }
}
