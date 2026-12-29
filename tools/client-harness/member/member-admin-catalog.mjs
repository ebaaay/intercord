import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const operator = startMemberOperator;
export const title = "Categories, announcements and permission sync in two signed-in Vesktop profiles";
export const limit = 240_000;

const path = "/v1/communities/" + acceptanceTarget.id;
const old = "Fixture source", source = "Fixture renamed source", target = "Fixture destination";
const kept = "fixture-kept", moved = "fixture-moved", anchor = "fixture-anchor", survivor = "fixture-survivor";
const news = "fixture-news", renamed = "fixture-updates", topic = "Fixture announcement topic";
const bulletin = "Fixture bulletin posted by the owner", retained = "Fixture post retained without its category";
const refusedPost = "Fixture denied announcement", textTopic = "Fixture text channel topic";

function catalogAfterDeletion(directory, removed) {
  return {
    categories: directory.categories.filter(({id}) => id !== removed),
    channels: directory.channels.map(channel => {
      if (channel.categoryId !== removed) return channel;
      const {categoryId, ...detached} = channel;
      return {...detached, category: "Text channels"};
    })
  };
}

function sidebarRows({categories, channels}) {
  return [
    ...channels.filter(channel => !channel.categoryId).map(({name}) => ["channel", name]),
    ...categories.flatMap(({id, name}) => [["category", name],
      ...channels.filter(({categoryId}) => categoryId === id).map(({name}) => ["channel", name])])
  ];
}

function desktop({client, bridge}, host) {
  const {page} = client, {via} = bridge;
  const socket = () => host.desktopSockets(via).find(wire => wire.readyState === wire.OPEN);
  const event = (start, op, kind) => host.events.slice(start)
    .find(event => event.via === via && event.op === op && (!kind || event.kind === kind));
  const wait = (read, value, label) => client.eventually(read, value, label);
  const directoryAfter = (start, label) => wait(() => host.received.slice(start).some(request => request.via === via &&
    request.path.split("?")[0] === path + "/directory" && [200, 304].includes(request.status)), true, label);
  const heading = name => page.getByText(name, {exact: true});
  const log = name => page.getByRole("log", {name: "Messages in " + name});
  return {client, page, via, heading, log, wait,
    ready: () => wait(() => !!socket() && !!event(0, "ready"), true, "The signed-in profile must have a live socket"),
    async refresh(start, label) {
      await wait(() => !!event(start, "event", "update"), true, label + " must reach the member over the live socket");
      await directoryAfter(event(start, "event", "update").requests, label + " must refresh the member directory");
    },
    async reconnect(label) {
      const previous = socket(), start = host.events.length;
      assert.ok(previous, label + " must start with a live socket");
      previous.terminate();
      await wait(() => !!socket() && socket() !== previous && !!event(start, "ready"), true, label + " must reconnect");
      await directoryAfter(event(start, "ready").requests, label + " must reread the directory after reconnect");
    },
    room: (name, shown, label) => wait(() => client.room(name).count(), Number(shown), label),
    sidebar: (expected, label) => wait(() => page.locator('[data-list-item-id^="intercord-channels___"], .ic-channel')
      .evaluateAll(rows => rows.flatMap(row => {
        const name = row.textContent.trim();
        if (row.matches(".ic-channel")) return [["channel", name]];
        return name && name !== "Text channels" && !row.querySelector(".ic-channel") ? [["category", name]] : [];
      })), sidebarRows(expected), label),
    order: (expected, names, label) => wait(async () => (await client.rooms()).filter(name => names.includes(name)), expected, label),
    categories: (expected, label) => wait(async () => (await heading(old).or(heading(source)).or(heading(target)).allTextContents())
      .map(name => name.trim()), expected, label)
  };
}

function editor({client, page, wait}) {
  const dialog = page.getByRole("dialog").filter({hasText: "Server settings"});
  const button = name => dialog.getByRole("button", {name, exact: typeof name === "string"});
  const click = async (name, label = `The owner must be able to select ${name}`) => {
    await button(name).click().catch(() => { throw new Error(label); });
  };
  const list = () => dialog.getByRole("heading", {name: "Channels", exact: true}).waitFor();
  const clean = () => dialog.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
  const edit = (name, type) => click(`Edit ${name}, ${type}`);
  const movedStatus = name => dialog.getByRole("status").filter({hasText: `Moved ${name}.`}).waitFor();
  const fill = (label, value) => dialog.getByLabel(label, {exact: true}).fill(value);
  const select = (name, value) => dialog.getByRole("combobox", {name, exact: true}).selectOption(value);
  const permissions = async (name, type) => {
    await edit(name, type);
    await click("Permissions");
    await dialog.getByRole("heading", {name: "Permissions of " + name, exact: true}).waitFor();
  };
  return {
    async open() {
      await client.pin().click({button: "right"});
      await client.choose("Server Settings");
      await click("Channels");
    },
    async close() {
      await clean();
      await page.keyboard.press("Escape");
      await wait(() => dialog.count(), 0, "The saved settings must close");
    },
    async create(name, type, parent) {
      await click("Create channel or category");
      await select("Type", type);
      await fill("Name", name);
      if (parent) await select("Category", parent);
      await click(type === "category" ? "Create category" : "Create channel");
      await list();
    },
    async rename(name, type, next, newTopic) {
      await edit(name, type);
      await fill("Name", next);
      if (newTopic) await fill("Topic", newTopic);
      await click("Save changes");
      await clean();
    },
    async remove(name, type, kind, warning) {
      await edit(name, type);
      await click("Delete " + kind);
      await dialog.getByRole("heading", {name: `Delete ${kind} ${name}?`, exact: true}).waitFor();
      if (warning) await dialog.getByText(warning).waitFor()
        .catch(() => { throw new Error("Deleting a category must explain that its channels and permissions stay"); });
      await click("Delete " + kind);
      await list();
    },
    async up(name) {
      await click(`Move ${name} up`);
      await movedStatus(name);
    },
    async move(name, parent, destination) {
      await select("Category of " + name, parent);
      await click(`Move ${name} to ${destination}`);
      await movedStatus(name);
    },
    async visibility(name, type, setting) {
      await permissions(name, type);
      await dialog.getByRole("group", {name: "View Channels", exact: true}).getByRole("radio", {name: setting, exact: typeof setting === "string"}).check();
      await click("Save changes");
      if (setting === "Deny") await click("Hide it anyway");
      await clean();
    },
    async sync(name) {
      await permissions(name, "Text");
      await click("Use those of the category");
      await click(/^Use the category.s permissions$/);
      await dialog.getByText("The permissions are those of the category again.", {exact: true}).waitFor();
    }
  };
}

export async function run({operators: [host], openSecond, ...primary}) {
  const peer = await host.openMember();
  await signIn({...primary, operator: host, actor: "alice"});
  const secondary = await openSecond();
  await signIn({...secondary, operator: host, actor: "bob"});
  const owner = desktop(primary, host), member = desktop(secondary, host), settings = editor(owner);
  await Promise.all([owner.ready(), member.ready()]);
  const bearer = () => host.received.findLast(request => request.via === member.via &&
    request.path.split("?")[0] === path + "/directory")?.headers.authorization;
  assert.ok(bearer()?.startsWith("Bearer "), "The ordinary Vesktop member must authenticate to the host");
  const catalog = async () => host.rememberDirectory(await host.owner.directory());
  const change = async (label, action) => {
    const start = host.events.length;
    await settings.open();
    await action();
    await settings.close();
    // A healthy socket's next poll is minutes away. Require its notice and the resulting read.
    await member.refresh(start, label);
  };
  const create = (name, type, parent) => change("Creating " + name, () => settings.create(name, type, parent));
  const reconnect = label => Promise.all([owner.reconnect(label + " for the owner"), member.reconnect(label + " for the member")]);
  const categories = async (expected, label) => {
    assert.deepEqual((await catalog()).categories.map(({name}) => name), expected, label + " at the host");
    await Promise.all([owner.categories(expected, label + " for the owner"), member.categories(expected, label + " for the member")]);
  };
  const announcementOrder = (expected, label) => Promise.all([owner, member]
    .map(view => view.order(expected, [anchor, renamed], label)));

  await create(old, "category");
  await create(target, "category");
  const initial = await catalog();
  const from = initial.categories.find(({name}) => name === old)?.id;
  const to = initial.categories.find(({name}) => name === target)?.id;
  assert.ok(from && to, "Creating categories must save both category IDs");
  await owner.categories([old, target], "The owner must see the new empty categories");
  await member.categories([], "Empty categories must stay out of the ordinary member's channel list");
  await create(kept, "text", from);
  await create(survivor, "text", from);
  await create(moved, "text", from);
  await create(anchor, "text", to);
  await categories([old, target], "The newly created categories must appear in order");
  await change("Renaming the category", () => settings.rename(old, "Category", source));
  await categories([source, target], "The renamed category must keep its place");
  await change("Reordering categories", () => settings.up(target));
  await categories([target, source], "Reordering must put the destination category first");

  await change("Editing the text channel topic", () => settings.rename(anchor, "Text", anchor, textTopic));
  const checkTopic = async () => {
    assert.equal((await catalog()).channels.find(({name}) => name === anchor)?.topic, textTopic,
      "The edited text channel topic must be stored at the host");
    for (const view of [owner, member]) {
      await view.client.room(anchor).click();
      await view.wait(() => view.page.locator(".ic-topic").allTextContents(), [textTopic],
        "Both Vesktop profiles must display the edited text channel topic");
    }
  };
  await checkTopic();
  await reconnect("Text channel topic");
  await checkTopic();

  await create(news, "announcement", to);
  assert.ok((await catalog()).channels.some(({name, type}) => name === news && type === "announcement"),
    "The host must create an announcement channel");
  await member.room(news, true, "The member must see the new announcement channel");
  await change("Editing the announcement", () => settings.rename(news, "Announcement", renamed, topic));
  const announcement = (await catalog()).channels.find(({name}) => name === renamed);
  assert.ok(announcement?.type === "announcement" && announcement.categoryId === to && announcement.topic === topic,
    "The edited channel must keep its announcement type and new topic at the host");
  await announcementOrder([anchor, renamed], "Editing the announcement must preserve its place");
  await change("Reordering the announcement", () => settings.up(renamed));
  await announcementOrder([renamed, anchor], "The reordered announcement must precede its anchor");
  await owner.client.room(renamed).click();
  await owner.client.write(bulletin);
  const announcementAccess = async () => {
    await member.client.openRoom(renamed);
    await member.wait(() => member.client.row(bulletin).count(), 1, "The member must read the owner's announcement");
    assert.equal(await member.client.composer.count(), 0, "An ordinary member must have no announcement composer");
    const history = () => host.messages(announcement.id).history();
    const before = await history();
    const response = await host.request("member announcement permission check", `${path}/channels/${announcement.id}/messages`, {
      method: "POST", headers: {authorization: bearer(), "content-type": "application/json"},
      body: JSON.stringify({content: refusedPost, nonce: randomUUID()})
    });
    await response.body.cancel();
    assert.equal(response.status, 403, "The host must refuse an ordinary member's announcement post");
    assert.deepEqual(await history(), before, "A refused announcement must not change the stored message history");
    for (const view of [owner, member]) {
      await view.client.room("general").click();
      await view.client.openRoom(renamed);
      assert.equal(await view.client.row(refusedPost).count(), 0, "A refused announcement must stay off both Vesktop screens");
    }
  };
  await announcementAccess();
  await reconnect("Announcement and category order");
  await categories([target, source], "Category order must survive reconnecting");
  await announcementOrder([renamed, anchor], "Announcement order must survive reconnecting");
  await announcementAccess();
  await owner.wait(() => owner.client.row(bulletin).count(), 1, "The owner must retain their announcement after reconnecting");
  assert.equal(await owner.client.composer.count(), 1, "The owner must keep the announcement composer after reconnecting");
  assert.ok((await host.messages(announcement.id).history()).some(({content}) => content === bulletin),
    "The owner's announcement must be stored at the host");
  await change("Deleting the announcement", () => settings.remove(renamed, "Announcement", "channel"));
  for (const view of [owner, member]) {
    await view.room(renamed, false, "Deleting must remove the announcement channel");
    await view.wait(() => view.log(renamed).count(), 0, "Deleting must close the announcement conversation");
  }

  await owner.client.room(kept).click();
  await owner.client.write(retained);
  await member.client.openRoom(kept);
  const visibility = (name, type, setting) => change("Changing visibility of " + name, () => settings.visibility(name, type, setting));
  await visibility(source, "Category", "Deny");
  await member.room(kept, false, "A synced channel must disappear when its category denies visibility");
  await member.room(moved, false, "The category deny must also reach the other synced channel");
  await visibility(kept, "Text", "Allow");
  await member.client.openRoom(kept);
  await member.wait(() => member.client.row(retained).count(), 1, "The channel exception must restore its conversation");
  await visibility(source, "Category", /^Default /);
  await member.room(moved, true, "Removing the category deny must restore synced channels");
  await visibility(source, "Category", "Deny");
  await member.room(moved, false, "A new category deny must reach the still-synced channel");
  await member.room(kept, true, "A channel exception must end sync and survive later category changes");
  await change("Restoring the category's permissions", () => settings.sync(kept));
  await member.room(kept, false, "Explicitly syncing must apply the category deny again");

  await change("Moving the hidden channel", () => settings.move(moved, to, target));
  assert.equal((await catalog()).channels.find(({name}) => name === moved)?.categoryId, to, "Moving must save the new parent");
  await member.room(moved, false, "Moving into an open category must preserve the channel's deny until explicitly synced");
  await reconnect("Moved channel and permission sync");
  await member.room(moved, false, "The moved channel must remain hidden after reconnecting");
  await member.room(kept, false, "The resynced channel must remain hidden after reconnecting");
  await change("Syncing a moved channel with its destination", () => settings.sync(moved));
  await member.room(moved, true, "Explicit sync must make the moved channel visible in the open destination");

  await visibility(survivor, "Text", "Allow");
  await member.room(survivor, true, "The member must see the permitted child before deletion");
  const profiles = [[owner, catalog], [member, async () => host.rememberDirectory(await peer.directory())]];
  const before = await Promise.all(profiles.map(([, read]) => read()));
  const permissions = async ({channels, categories}) => {
    const rows = [...categories, ...channels];
    return Promise.all(rows.filter(({id}) => id !== from).map(async ({id}) => {
      const rule = await host.owner.permissions(id);
      assert.ok(rule?.id === id, "The owner must read permissions for every remaining catalog entry");
      return rule;
    }));
  };
  const rules = (await permissions(before[0])).map(rule => rule.parent === from ? {...rule, parent: null, synced: false} : rule);
  const checkSidebar = async (view, expected, label) => {
    await view.sidebar(expected, label);
    for (const {name, canSend} of expected.channels) {
      await view.client.room(name).click();
      await view.log(name).waitFor();
      await view.wait(() => view.client.composer.count(), Number(canSend),
        "Every visible channel must keep its posting permissions in Vesktop");
    }
  };
  for (const [index, [view]] of profiles.entries()) {
    await checkSidebar(view, before[index], "Each sidebar must show its entire catalog before deletion");
  }
  await change("Deleting the populated category", () => settings.remove(source, "Category", "category",
    /The 2 channels in it will stay, without a category, and with the same permissions/));
  const checkDeletion = async () => {
    const ownerCatalog = await catalog();
    for (const [index, [view, read]] of profiles.entries()) {
      const expected = catalogAfterDeletion(before[index], from);
      const {channels, categories} = index === 0 ? ownerCatalog : await read();
      assert.deepEqual({channels, categories}, expected, "Deleting a category must preserve the rest of the host catalog");
      await checkSidebar(view, expected, "Deleting a category must preserve the rest of each Vesktop sidebar");
    }
    assert.deepEqual(await permissions(ownerCatalog), rules, "Deleting a category must preserve permissions on all remaining entries");
  };
  await checkDeletion();
  await reconnect("Category deletion");
  await checkDeletion();
  await owner.client.openRoom(kept);
  await owner.wait(() => owner.client.row(retained).count(), 1, "The uncategorized child must keep its message history");
}
