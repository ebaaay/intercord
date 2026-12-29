import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const operator = startMemberOperator;
export const title = "Channel management in Vesktop as owner, then as member (owner changes via fixture in the second pass)";
export const limit = 240_000;

const {id: community, origin} = acceptanceTarget;
const path = "/v1/communities/" + community;
const slowmode = 15;
const anchor = "fixture-destination-anchor";
const source = "Fixture channel source", destination = "Fixture channel destination";
const place = (parent, after = null) => ({parent, after});
const view = deny => ({allow: "0", deny: deny ? "1024" : "0"});
const permission = (from, to) => ({type: "role", id: "everyone", from: view(from), to: view(to)});

async function saved(owner, action, label) {
  const result = await owner.change(action);
  assert.equal(result.state, "saved", label);
  return result.channel;
}

export async function run({operators: [host], openSecond, ...desktop}) {
  const {owner} = host;
  const create = (name, type, parent = null) => saved(owner, {action: "create", channel: {name, type, parent}}, "Fixture setup must create " + name);
  const from = await create(source, "category");
  const to = await create(destination, "category");
  // An ordinary member only sees categories with a visible child.
  const sourceAnchor = await create("fixture-source-anchor", "text", from);
  const after = await create(anchor, "text", to);
  const member = await host.openMember();
  await pass(desktop, host, member, {from, to, sourceAnchor, after}, true);
  await pass(await openSecond(), host, owner, {from, to, sourceAnchor, after}, false);
}

async function pass({client, session, bridge}, host, peer, {from, to, sourceAnchor, after}, onScreenOwner) {
  const {owner} = host, {page} = client;
  const settings = page.getByRole("dialog").filter({hasText: "Server settings"});
  const option = label => settings.getByRole("button", {name: label, exact: true});
  const named = onScreenOwner ? "fixture-on-screen-owner" : "fixture-on-screen-member";
  const renamed = named + "-renamed", first = named + " first post", kept = named + " kept draft";
  const bypass = [named + " owner first", named + " owner second"];
  const room = client.room(renamed), log = page.getByRole("log", {name: "Messages in " + renamed});
  const via = bridge.via, socket = () => host.desktopSockets(via).find(wire => wire.readyState === wire.OPEN);
  const wait = (read, expected, label, ms) => client.eventually(read, expected, label, ms);
  const count = (locator, expected, label) => wait(() => locator.count(), expected, label);
  const seen = (locator, label) => locator.waitFor().catch(() => { throw new Error(label); });
  const click = (locator, label) => locator.click().catch(() => { throw new Error(label); });
  const notice = (start, route, op, kind) => host.events.slice(start).find(event =>
    event.via === route && event.op === op && (!kind || event.kind === kind));
  const directory = async actor => host.rememberDirectory(await actor.directory());
  const screenOrder = (order, label) => wait(async () => (await client.rooms())
    .filter(name => [named, renamed, anchor].includes(name)), order, label);
  const scopedOrder = ({channels}) => channels.filter(({categoryId}) => categoryId === to).map(({name}) => name);
  const discord = await signIn({client, session, operator: host, actor: onScreenOwner ? "alice" : "bob"});
  await wait(() => !!socket() && !!notice(0, via, "ready"), true, "Channel settings need a live Vesktop socket");
  const bearer = host.received.findLast(request => request.via === via && request.path.split("?")[0] === path + "/directory")?.headers.authorization;
  assert.ok(bearer?.startsWith("Bearer "), "The signed-in Vesktop profile must authenticate to the host");
  await page.clock.install();
  const key = randomUUID(), liveFrom = host.events.length;
  const sub = peer.native.watchDirectory(peer.event, key, peer.visit, origin, community);
  let id;
  try {
    assert.equal(await sub, "refresh", "The fixture observer must connect to the live catalog");
    await wait(() => !!notice(liveFrom, "fixture owner", "ready"), true, "The fixture observer must receive live readiness");
    const update = async (action, ui, label) => {
      const start = host.events.length, requestStart = host.received.length, began = Date.now();
      const live = peer.native.nextDirectoryUpdate(peer.event, key);
      const trace = async () => {
        const fixture = await live;
        const writes = host.received.slice(requestStart).filter(({method}) => method !== "GET")
          .map(({via, method, status, at}) => [via, method, status, at - began]);
        const frames = host.events.slice(Math.max(0, start - 3)).map(({via, op, kind, at}) => [via, op, kind, at - began]);
        return `fixture ${fixture}, owner on screen ${onScreenOwner}, writes ${JSON.stringify(writes)}, frames ${JSON.stringify(frames)}`;
      };
      if (onScreenOwner) await ui();
      else {
        // Prevent directory polling from making the member's live assertion pass.
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        try {
          await authorized(action, label);
          await wait(() => !!notice(start, via, "event", "update"), true, label + " must reach Vesktop over the live socket")
            .catch(async () => { throw new Error(`${label} must reach Vesktop over the live socket (${await trace()})`); });
        } finally {
          await page.clock.resume();
        }
      }
      if (await live !== "refresh") throw new Error(`${label} must refresh the fixture over its live socket (${await trace()})`);
    };
    const authorized = async (action, label) => {
      const changed = await saved(owner, action, label + " must succeed through the owner fixture");
      if (action.action === "create") id = changed;
    };
    const openSettings = async () => {
      await client.pin().click({button: "right"});
      await click(client.menu.getByRole("menuitem", {name: "Server Settings", exact: true}), "The owner must be offered Server Settings");
      await click(option("Channels"), "The owner must be offered the Channels settings section");
    };
    const closeSettings = async () => {
      await settings.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
      await page.keyboard.press("Escape");
      await count(settings, 0, "Server settings must close after the saved change");
    };
    const edit = name => click(option("Edit " + name + ", Text"), "The owner must be able to edit " + name);
    const save = label => click(option("Save changes"), label);
    const select = (name, value, label) => settings.getByRole("combobox", {name}).selectOption(value)
      .catch(() => { throw new Error(label); });
    const reconnect = async label => {
      const old = socket(), start = host.events.length;
      assert.ok(old, label + " must start with an open socket");
      old.terminate();
      await wait(() => !!socket() && socket() !== old && !!notice(start, via, "ready"), true, label + " must establish a new live socket");
      await wait(() => host.received.slice(notice(start, via, "ready").requests).some(request =>
        request.via === via && request.path.split("?")[0] === path + "/directory" && [200, 304].includes(request.status)),
      true, label + " must reread the host catalog after reconnect");
    };
    const reopen = async () => {
      await client.leaveThroughDiscord();
      await client.closed(discord, "Closing the community must return to Discord");
      const start = host.events.length;
      await client.pin().click();
      await seen(client.room("general"), "The signed-in community must reopen");
      await wait(() => !!notice(start, via, "ready"), true, "The reopened community must subscribe before the next catalog change");
    };
    const peerChannel = async () => (await directory(peer)).channels.find(channel => channel.id === id);
    const order = async label => {
      for (const actor of [owner, peer]) {
        const catalog = await directory(actor);
        assert.deepEqual(scopedOrder(catalog), [renamed, anchor], label + " at the host and fixture");
      }
      await screenOrder([renamed, anchor], label + " in Vesktop");
    };

    await update({action: "create", channel: {type: "text", name: named, parent: from}}, async () => {
      await openSettings();
      await click(option("Create channel or category"), "The owner must be able to open channel creation");
      await settings.getByLabel("Name", {exact: true}).fill(named);
      await select(/^Category$/, from, "The create form must offer the source category");
      await click(option("Create channel"), "The owner must be able to save the new channel");
    }, "Creating the channel");
    const created = (await directory(owner)).channels.find(channel => channel.name === named);
    assert.equal(created?.categoryId, from, "The host must create the channel in the source category");
    id = created.id;
    await screenOrder([named, anchor], "The newly created channel must appear in Vesktop");

    const nameChange = {name: {from: named, to: renamed}};
    await update({action: "update", id, changes: nameChange}, async () => {
      await edit(named);
      await settings.getByLabel("Name", {exact: true}).fill(renamed);
      await save("The owner must be able to save the new channel name");
      await settings.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
      await click(option("Back to all channels"), "The owner must be able to return to the channel list");
    }, "Renaming the channel");
    assert.equal((await peerChannel())?.name, renamed, "The fixture must see the renamed channel with its original ID");
    await screenOrder([renamed, anchor], "The renamed channel must replace the old row in Vesktop");

    await update({action: "move", id, from: place(from, sourceAnchor), to: place(to, after)}, async () => {
      await select("Category of " + renamed, to, "The channel list must offer the destination category");
      await click(option("Move " + renamed + " to " + destination), "The owner must be able to move the channel between categories");
    }, "Moving the channel between categories");
    assert.equal((await peerChannel())?.categoryId, to, "The fixture must see the new category");
    await screenOrder([anchor, renamed], "The moved channel must appear after the destination anchor");
    await update({action: "move", id, from: place(to, after), to: place(to)}, async () => {
      const destinationList = settings.getByRole("list", {name: "Channels in " + destination, exact: true});
      await click(destinationList.getByRole("button", {name: "Move " + renamed + " up", exact: true}),
        "The owner must be able to reorder the channel in its new category");
    }, "Reordering the channel");
    await order("The reordered channel must precede its destination anchor");

    const slowChange = {slowmode: {from: 0, to: slowmode}};
    await update({action: "update", id, changes: slowChange}, async () => {
      await edit(renamed);
      await select(/^Slowmode/, String(slowmode), "The channel editor must offer the slowmode duration");
      await save("The owner must be able to set slowmode in Server Settings");
      await closeSettings();
    }, "Setting slowmode");
    assert.equal((await owner.channel(id)).slowmode, slowmode, "The host must persist the selected slowmode");
    await reconnect("Reordering");
    await order("The destination order must survive the socket reconnect");
    await reopen();
    await order("The destination order must survive closing and reopening the community");

    const history = host.messages(id);
    const openRoom = async () => {
      await click(room, "Vesktop must be able to open the managed channel");
      await seen(log, "The managed channel must open its conversation");
    };
    await openRoom();
    for (const content of bypass) {
      if (onScreenOwner) {
        await client.write(content);
        await seen(client.row(content), "The owner must post twice without waiting for slowmode");
      } else {
        assert.equal((await history.post(content)).authorId, owner.memberId, "The owner fixture must bypass slowmode");
      }
    }
    const stored = async content => (await history.history()).filter(message => message.content === content).length;
    assert.equal((await history.history()).filter(message => bypass.includes(message.content) &&
      message.authorId === owner.memberId).length, 2, "Both owner posts must be stored during slowmode");
    await seen(client.row(bypass[0]), "The open conversation must contain a message before changing visibility");

    if (!onScreenOwner) {
      await client.pin().click({button: "right"});
      assert.ok(!(await client.menuItems()).includes("Server Settings"), "An ordinary member must have no Server Settings");
      await client.closeMenu();
      await room.click({button: "right"});
      assert.ok(!(await client.menuItems()).some(item => /^(Create|Edit|Delete) Channel$|^Permissions$/.test(item)),
        "An ordinary member must have no channel management menu items");
      await client.closeMenu();

      const auth = () => host.received.findLast(request => request.via === via && request.headers.authorization)?.headers.authorization ?? bearer;
      const direct = (method, suffix, body) => host.request("member permission check", path + suffix, {
        method, headers: {authorization: auth(), "content-type": "application/json"}, body: JSON.stringify(body)
      });
      for (const [operation, method, suffix, content] of [
        ["create", "POST", "/channel-settings", {type: "text", name: named + "-denied", parent: to}],
        ["rename", "PATCH", "/channel-settings/" + id, {changes: {name: {from: renamed, to: named}}}],
        ["move", "POST", "/channel-settings/" + id + "/move", {from: place(to), to: place(from, sourceAnchor)}],
        ["reorder", "POST", "/channel-settings/" + id + "/move", {from: place(to), to: place(to, after)}],
        ["change slowmode", "PATCH", "/channel-settings/" + id, {changes: {slowmode: {from: slowmode, to: 0}}}],
        ["hide", "PATCH", "/channel-permissions/" + id, {changes: [permission(false, true)]}],
        ["delete", "POST", "/channel-settings/" + id + "/delete", {name: renamed}]
      ]) {
        const response = await direct(method, suffix, {...content, request_id: randomUUID()});
        await response.body.cancel();
        assert.equal(response.status, 403, "The host must forbid an ordinary member to " + operation);
      }

      await client.write(first);
      await seen(client.row(first), "The first ordinary member post must succeed");
      const postStart = host.received.length;
      await client.write(kept);
      await wait(() => host.received.slice(postStart).some(request => request.via === via &&
        request.method === "POST" && request.path === path + "/channels/" + id + "/messages" && request.status === 429),
      true, "The host must refuse the second ordinary member post inside slowmode");
      const draftText = () => client.composer.innerText().catch(() => { throw new Error("Slowmode must leave the composer available"); });
      const timer = page.getByRole("timer", {name: "Time until you can send"});
      await seen(timer, "The composer must show the remaining slowmode time");
      assert.match(await timer.innerText().catch(() => { throw new Error("The visible slowmode countdown must have a value"); }), /^0:(?:0[1-9]|1[0-5])$/, "The slowmode countdown must show a positive time");
      assert.equal(await draftText(), kept, "Slowmode must keep the refused text in the composer");
      assert.equal(await stored(kept), 0, "The refused slowmode draft must not be stored");
      await reconnect("Slowmode");
      const refused = await direct("POST", "/channels/" + id + "/messages", {content: kept, nonce: randomUUID()});
      const limit = await refused.json().catch(() => ({}));
      assert.ok(refused.status === 429 && limit.reason === "slowmode" && limit.retryAfterMs > 0,
        "The host must still refuse the ordinary member after reconnect during the slowmode window");
      await wait(() => timer.count(), 0, "The slowmode countdown must expire", slowmode * 1000 + 5000);
      assert.equal(await draftText(), kept, "The same draft must remain after reconnect and expiry");
      await client.composer.press("Enter");
      await seen(client.row(kept), "The ordinary member must be able to submit the retained draft after slowmode");
      assert.equal(await stored(kept), 1, "The retained draft must be stored once");
    } else {
      const ordinary = host.messages(id, peer);
      assert.equal((await ordinary.post(first)).authorId, peer.memberId, "The fixture member's first post must succeed");
      const {rateLimited} = await ordinary.post(kept);
      assert.ok(rateLimited?.slowmode && rateLimited.retryAfterMs > 0, "The fixture member must receive a measured slowmode refusal");
      await delay(rateLimited.retryAfterMs);
      assert.equal((await ordinary.post(kept)).authorId, peer.memberId, "The fixture member must post after the measured wait");
    }

    const setHidden = async hidden => {
      const label = hidden ? "Hiding the channel" : "Restoring the channel";
      await update({action: "permissions", id, changes: [permission(!hidden, hidden)]}, async () => {
        await openSettings();
        await edit(renamed);
        await click(option("Permissions"), "The owner must be able to open channel permissions");
        await settings.getByRole("group", {name: "View Channels", exact: true})
          .getByRole("radio", {name: hidden ? "Deny" : /^Default /}).check();
        await save(label + " must be offered in channel permissions");
        if (hidden) await click(option("Hide it anyway"), "The owner must be asked to confirm hiding the channel");
        await closeSettings();
      }, label);
    };
    const gone = async label => {
      await count(room, 0, label + " must remove the channel from the Vesktop list");
      await count(log, 0, label + " must close the open conversation");
      const html = await page.locator("body").innerHTML();
      assert.ok(![id, renamed, ...bypass, first, kept].some(value => html.includes(value)), label + " must remove the channel and its messages from the page");
    };
    await setHidden(true);
    if (onScreenOwner) {
      assert.equal(await peer.native.history(peer.event, host.address, origin, community, id, peer.visit), "revoked",
        "Hiding must revoke the fixture member's message history");
      assert.equal(await peerChannel(), undefined, "Hiding must remove the channel from the fixture member's directory");
      await seen(log, "The owner must keep their open conversation when the member loses visibility");
    } else {
      await gone("Hiding");
      await reconnect("Visibility revocation");
      await gone("Reconnecting while hidden");
      await reopen();
      await gone("Reopening while hidden");
    }
    await setHidden(false);
    assert.equal((await peerChannel())?.id, id, "Restoring visibility must return the same channel to the fixture");
    await openRoom();
    await seen(client.row(kept), "Restoring visibility must return the channel's existing messages in Vesktop");
    await order("Restoring visibility must preserve the channel order");
    if (onScreenOwner) {
      assert.ok((await host.messages(id, peer).history()).some(message => message.content === kept),
        "Restoring visibility must return the channel's existing messages to the fixture member");
    }

    await seen(log, "Deletion must start with the channel open in Vesktop");
    await update({action: "delete", id, name: renamed}, async () => {
      await openSettings();
      await edit(renamed);
      await click(option("Delete channel"), "The owner must be offered channel deletion");
      await seen(settings.getByRole("heading", {name: "Delete channel " + renamed + "?"}), "Deleting must name the channel and ask for confirmation");
      await click(option("Delete channel"), "The owner must be able to confirm deletion");
      await seen(settings.getByRole("heading", {name: "Channels", exact: true}), "A saved deletion must return to the channel list");
      await closeSettings();
    }, "Deleting the channel");
    await gone("Deleting");
    assert.equal(await peerChannel(), undefined, "The fixture must lose the deleted channel");
    assert.equal((await directory(owner)).channels.some(channel => channel.id === id), false, "The host must remove the deleted channel from the owner's directory");
  } finally {
    peer.native.unwatchDirectory(peer.event, key);
  }
}
