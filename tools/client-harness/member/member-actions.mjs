/* global window -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Signed-in message actions, live delivery, fallback and permission changes in Vesktop";

const room = "arcade-fixture";
const text = {
  parent: "A question from the fixture owner",
  other: "The fixture owner's first draft",
  corrected: "The fixture owner's correction",
  missed: "This leaves during the live outage",
  reply: "An answer from the Vesktop member",
  own: "The Vesktop member's first draft",
  edited: "The Vesktop member's correction",
  retry: "The Vesktop member retries delivery"
};

// Search hidden text, text split across elements, serialized HTML and decoded attributes.
function contains(locator, patterns) {
  return locator.evaluate((root, needles) => {
    const values = [root.textContent, root.outerHTML];
    for (const element of [root, ...root.querySelectorAll("*")]) {
      for (const {value} of element.attributes) values.push(value);
    }
    return values.some(value => needles.some(pattern => pattern.test(value)));
  }, patterns);
}

export async function run({client, session, bridge, operators: [operator]}) {
  const {page} = client;
  const channel = operator.second;
  const log = page.getByRole("log", {name: "Messages in " + room});
  const document = page.locator("html");
  const host = operator.messages(channel);
  const parent = await host.post(text.parent);
  const other = await host.post(text.other);
  const missed = await host.post(text.missed);
  const requests = (method, start = 0, end) => operator.received.slice(start, end).filter(request =>
    request.via === "desktop" && request.method === method &&
      new RegExp(`/channels/${channel}/messages(?:/[^/]+)?$`).test(request.path.split("?", 1)[0]));
  const row = content => client.rows.filter({has: page.getByText(content, {exact: true})});
  const byId = id => log.locator(`li[id="ic-post-${id}"] .ic-message`);
  const count = (locator, expected, label) => client.eventually(() => locator.count(), expected, label);
  const has = (locator, label) => locator.waitFor().catch(() => { throw new Error(label); });
  const stored = async (content, label) => {
    const matches = (await host.history()).filter(message => message.content === content);
    assert.equal(matches.length, 1, label);
    return matches[0];
  };
  const watched = start => client.eventually(() => operator.events.slice(start).some(({op, channel: name}) =>
    op === "watching" && name === channel), true, "The member's channel watch must be live", 30_000);
  const settled = (start = 0, minimum = 1) => client.eventually(() => {
    const reads = requests("GET", start);
    return reads.length >= minimum && reads.every(({status}) => status === 200);
  }, true, "The channel's history reads must finish");

  await signIn({client, session, operator});
  const opened = operator.events.length, openingReads = operator.received.length;
  await client.openRoom(room);
  await has(byId(parent.id), "The other member's reply target must be visible");
  await watched(opened);
  await settled(openingReads, 2);

  await client.action(byId(parent.id), "Reply");
  await client.write(text.reply);
  await count(row(text.reply), 1, "The member's reply must show exactly once");
  const reply = await stored(text.reply, "The host must store exactly one reply");
  assert.notEqual(reply.authorId, operator.owner.memberId, "The reply must belong to the signed-in Vesktop member");
  assert.equal(reply.replyTo, parent.id, "The host must store the selected reply parent");
  await has(byId(reply.id).locator(".ic-quote").getByText(text.parent, {exact: true}), "The reply must quote the selected parent");

  await client.write(text.own);
  await count(row(text.own), 1, "The member's own post must show exactly once");
  const own = await stored(text.own, "The host must store exactly one copy of the member's post");
  await client.action(byId(own.id), "Edit Message");
  await page.locator(".ic-inline-edit textarea").fill(text.edited);
  await page.keyboard.press("Enter");
  await client.eventually(() => requests("PATCH").map(({status}) => status >= 200 && status < 300),
    [true], "The host must accept exactly one edit request");
  await count(row(text.edited), 1, "The member's edit must show exactly once");
  assert.equal(await row(text.own).count(), 0, "The old text must leave the edited row");
  const edited = await stored(text.edited, "The host must store exactly one copy of the edited post");
  assert.ok(edited.id === own.id && edited.editedAt, "The edit must update the original host message");
  assert.equal(requests("PATCH").length, 1, "Editing must send one request");

  await byId(own.id).getByRole("article").click({button: "right"});
  await client.choose("Delete Message");
  const dialog = page.getByRole("alertdialog");
  await has(dialog, "Deleting a message must open the confirmation");
  assert.equal(requests("DELETE").length, 0, "Nothing may be deleted before confirmation");
  await dialog.getByRole("button", {name: "Delete", exact: true}).click();
  await client.eventually(() => requests("DELETE").map(({status}) => status >= 200 && status < 300),
    [true], "The host must accept exactly one deletion request");
  await count(byId(own.id), 0, "The deleted member post must leave the page");
  assert.ok(!(await host.history()).some(({id}) => id === own.id), "The host must remove the member's post");

  const article = byId(other.id).getByRole("article");
  await article.hover();
  const toolbar = article.getByRole("group");
  await has(toolbar.getByLabel("Reply", {exact: true}), "The other member's toolbar must open");
  const forbidden = /^(Edit|Delete) Message$/;
  await page.keyboard.down("Shift");
  try {
    assert.equal(await toolbar.getByLabel(forbidden).count(), 0, "The other member's toolbar must omit Edit and Delete");
  } finally {
    await page.keyboard.up("Shift");
  }
  await article.click({button: "right"});
  const items = await client.menuItems();
  assert.ok(items.includes("Reply"), "The other member's message menu must open");
  assert.ok(!items.some(item => forbidden.test(item)), "The other member's message menu must omit Edit and Delete");
  await client.closeMenu();

  // With renderer timers paused, a periodic history read cannot make either live assertion pass.
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  try {
    const change = async (write, label, check) => {
      const from = operator.received.length;
      const notices = operator.events.length;
      await write();
      let notice;
      await client.eventually(() => !!(notice = operator.events.slice(notices).find(({op, channel: name}) =>
        op === "message" && name === channel)), true, "The host must announce " + label);
      assert.equal(requests("GET", from, notice.requests).length, 0, "A history read cannot precede the live notice for " + label);
      await check();
    };
    await change(() => host.edit(other.id, text.corrected), "the edit", () =>
      count(row(text.corrected), 1, "The other member's edit must appear live"));
    assert.equal(await row(text.other).count(), 0, "The other member's old text must disappear after the live edit");
    await change(() => host.remove(parent.id), "the parent deletion", async () => {
      await count(byId(parent.id), 0, "The other member's deleted parent must disappear live");
      const replyRow = byId(reply.id);
      await has(replyRow.locator(".ic-quote").getByText(/message (?:was |has been )?deleted/i), "The live reply must say its parent was deleted");
      const parentText = [new RegExp(RegExp.escape(text.parent))];
      assert.ok(!await contains(replyRow, parentText) && !await contains(document, parentText),
        "The deleted parent's text must be absent from the reply and the page");
    });
  } finally {
    await page.clock.resume();
  }

  const retriedFrom = operator.received.length;
  bridge.faults.dropAcknowledgements = 1;
  await client.write(text.retry);
  const alert = page.getByRole("alert").filter({hasText: "Couldn’t confirm delivery"});
  await has(alert, "Losing a stored post's answer must offer Retry");
  const first = await stored(text.retry, "The lost answer must follow a stored post");
  await alert.getByRole("button", {name: "Retry", exact: true}).click();
  await client.eventually(() => requests("POST", retriedFrom).map(({status}) => status >= 200 && status < 300),
    [true, true], "Both post attempts must succeed at the host");
  await has(page.locator('.ic-composer[aria-busy="false"]'), "The retry must finish in the composer");
  await alert.waitFor({state: "hidden"});
  const retried = await stored(text.retry, "Retry must leave exactly one stored message");
  assert.equal(retried.id, first.id, "Retry must keep the original host message");
  await count(row(text.retry), 1, "Retry must leave exactly one message on the page");
  const posts = requests("POST", retriedFrom);
  assert.equal(new Set(posts.map(({body}) => JSON.parse(body).nonce)).size, 1, "Retry must reuse the post nonce");

  // Switch back to the populated channel for a fresh watch, with no writes in the observation window.
  await client.room("general").click();
  await page.getByRole("log", {name: "Messages in general"}).waitFor();
  const watching = operator.events.length, opening = operator.received.length;
  await client.openRoom(room);
  await watched(watching);
  await settled(opening, 2);
  const live = operator.desktopSockets().find(socket => socket.readyState === socket.OPEN);
  assert.ok(live, "The live socket must be open before measuring idle history");
  const idleFrom = operator.received.length;
  await delay(12_000);
  assert.equal(live.readyState, live.OPEN, "The same live socket must stay open during the idle window");
  const timedReads = operator.received.slice(idleFrom).filter(({method, via, path}) =>
    method === "GET" && via === "desktop" && /\/channels\/[^/]+\/messages$/.test(path.split("?", 1)[0]));
  assert.equal(timedReads.length, 0, "Healthy live delivery must start no timed history read for 12 seconds");

  // The directory can request a read on socket loss. Drain that wakeup with the
  // renderer clock paused, then advance the four-second history timer separately.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const offlineFrom = operator.received.length;
  bridge.faults.holdLiveUpgrade = true;
  live.terminate();
  try {
    await settled(offlineFrom);
    await page.clock.runFor(2100);
    await client.eventually(() => operator.received.slice(offlineFrom).some(({via, path, status}) =>
      via === "desktop" && /\/directory(?:\?|$)/.test(path) && status >= 200 && status < 400),
    true, "The directory refresh on socket loss must finish");
    await settled(offlineFrom, 2);
    await has(byId(missed.id), "The message must still be visible after the socket breaks");
    await host.remove(missed.id);
    const deletedAt = operator.received.length;
    assert.equal(await byId(missed.id).count(), 1, "The missed deletion must stay visible before the polling timer runs");
    await page.clock.runFor(4000);
    await client.eventually(() => requests("GET", deletedAt).some(({status}) => status === 200),
      true, "A timed history read must succeed while the live socket is blocked");
    await count(byId(missed.id), 0, "A deletion missed during the live outage must disappear by polling");
  } finally {
    bridge.faults.holdLiveUpgrade = false;
    operator.desktopSockets().forEach(socket => socket.terminate());
    await page.clock.resume();
  }
  await watched(operator.events.length);

  const documentMark = randomUUID();
  await page.evaluate(mark => { window.memberActionsDocument = mark; }, documentMark);
  await has(client.composer, "The member must begin with a composer");
  await operator.deny(channel, "0", "2048");
  await count(client.composer, 0, "Revoking posting must remove the composer");
  await has(byId(reply.id), "Revoking posting must leave the channel readable");
  const retained = await host.history();
  const {members} = await operator.owner.directory();
  const authorIds = new Set(retained.map(({authorId}) => authorId));
  const authors = members.filter(({id}) => authorIds.has(id));
  assert.equal(authors.length, authorIds.size, "The fixture must identify all authors in the channel's history");
  const authorLines = authors.map(({name}) => new RegExp(`(?<![\\p{L}\\p{N}_])${RegExp.escape(name)}(?![\\p{L}\\p{N}_])`, "u"));
  for (const author of authorLines) {
    assert.ok(await contains(log, [author]), "The channel must show an author line for each fixture member");
  }
  // The community roster stays authorized and can show these names in another channel.
  const hideRoster = page.getByRole("button", {name: "Hide Member List"});
  if (await hideRoster.isVisible()) await hideRoster.click();
  await operator.deny(channel, "2048", "3072");
  await count(client.room(room), 0, "Revoking view must remove the channel");
  await count(log, 0, "Revoking view must close the channel's conversation");
  for (const {id} of retained) {
    assert.equal(await page.locator(`[id="ic-post-${id}"]`).count(), 0, "Revoking view must clear all of the channel's rows");
  }
  const messages = Object.values(text).map(content => new RegExp(RegExp.escape(content)));
  assert.ok(!await contains(document, [...messages, ...authorLines]), "Revoking view must remove all channel text and author lines from the page");
  assert.ok(await page.evaluate(mark => window.memberActionsDocument === mark, documentMark), "Permission changes must apply without a reload");
}
