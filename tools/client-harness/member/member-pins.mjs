import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {results} from "../lib/config.mjs";
import {join} from "node:path";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Signed-in message pins, live updates, permission loss and a second page";

export async function run({client, session, openSecond, operators: [host]}) {
  const channel = host.second, room = "arcade-fixture", owner = host.messages(channel);
  // Nobody here has this ID. The list shows a neutral name and leaves the rest as text.
  const text = "A pinned fixture @Unknown member **as text**";
  const post = await owner.post("A pinned fixture <@123> **as text**");
  const pinBit = String(1n << 51n);
  const rights = async (from, to) => assert.deepEqual(await host.owner.change({action: "permissions", id: channel,
    changes: [{type: "role", id: "everyone", from: {allow: from, deny: "0"}, to: {allow: to, deny: "0"}}]}),
  {state: "saved", channel});
  await rights("0", pinBit);
  await signIn({client, session, operator: host});
  await client.openRoom(room);
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "alice"});
  await second.client.openRoom(room);

  const panel = view => view.page.getByRole("dialog", {name: "Pinned Messages", exact: true});
  const header = view => view.page.getByRole("button", {name: "Pinned Messages", exact: true});
  const menu = (view, label) => view.menu.getByRole("menuitem", {name: label, exact: true});
  const row = view => view.page.locator(`[id="ic-post-${post.id}"]`).getByRole("article");
  const action = async view => row(view).click({button: "right"});
  const watch = via => host.events.some(event => event.via === via && event.op === "watching" && event.channel === channel);
  await second.client.eventually(() => watch("second desktop"), true, "The second window must be connected");

  const rowPicture = row(second.client).locator('img[class^="avatar_"][src*="/avatars/"]');
  const listedPicture = panel(second.client).locator('.ic-pin-preview img[src*="/avatars/"]');
  const loadedPicture = picture => picture.evaluate(image => image.naturalWidth > 0 ? image.currentSrc : "");
  await rowPicture.waitFor();
  const rowSource = await rowPicture.getAttribute("src");
  await second.client.eventually(() => loadedPicture(rowPicture), rowSource, "The channel row must load its member picture");
  const pictureRequests = () => second.session.answered.filter(request => request.url === rowSource).length;
  const beforePreview = pictureRequests();

  await header(second.client).press("Enter");
  await panel(second.client).getByText("No pinned messages yet.").waitFor();
  console.log("member-pins: both members signed in and the list is empty");
  await action(client);
  await client.choose("Pin Message");
  const confirmation = client.page.getByRole("dialog", {name: "Pin Message"});
  const beforePin = host.events.length;
  await confirmation.getByRole("button", {name: "Pin", exact: true}).press("Enter");
  await second.client.eventually(() => host.events.slice(beforePin).some(event =>
    event.via === "second desktop" && event.op === "message" && event.channel === channel && event.kind === "update"),
  true, "The second window must receive the pin update on its existing socket");
  await panel(second.client).getByText(text, {exact: true}).waitFor().catch(() => {
    throw new Error("The open pinned-message list did not show the pin after its socket notice");
  });
  await listedPicture.waitFor();
  await second.client.eventually(() => loadedPicture(listedPicture), rowSource, "The pin list must show the same member picture");
  assert.equal(pictureRequests(), beforePreview, "The pin list must reuse the loaded member picture");
  await client.page.getByRole("img", {name: "Pinned Message"}).waitFor();
  await panel(second.client).getByRole("button", {name: "Jump"}).press("Enter");
  await panel(second.client).waitFor({state: "hidden"});
  await row(second.client).and(second.client.page.locator(":focus")).waitFor();
  console.log("member-pins: confirmed pin arrived across windows and Jump restored focus");

  const {members} = await host.owner.directory();
  const bob = members.find(member => member.id !== host.owner.memberId);
  assert.ok(bob, "The signed-in member must be in the directory");
  const reader = host.messages(channel, await host.openMember("bob", bob.id));
  await action(second.client);
  await menu(second.client, "Unpin Message").waitFor();
  assert.equal(await reader.pin(post.id, false), "confirmed");
  await menu(second.client, "Pin Message").waitFor();
  assert.equal(await reader.pin(post.id, true), "confirmed");
  await menu(second.client, "Unpin Message").waitFor();
  await second.client.page.keyboard.press("Escape");

  const neighbourText = "Another pinned fixture";
  const neighbour = await owner.post(neighbourText);
  assert.equal(await reader.pin(neighbour.id, true), "confirmed");
  await header(second.client).press("Enter");
  const peerList = panel(second.client);
  const peerRow = content => peerList.getByRole("article").filter({hasText: content});
  const cross = card => card.getByRole("button", {name: "Unpin message from Starlight", exact: true});
  const peerFocus = second.client.page.locator(":focus");
  await cross(peerRow(neighbourText)).focus();
  assert.equal(await reader.pin(neighbour.id, false), "confirmed");
  await peerRow(text).locator(":focus").waitFor();
  await cross(peerRow(text)).focus();
  assert.equal(await reader.pin(post.id, false), "confirmed");
  await peerList.getByRole("button", {name: "Close", exact: true}).and(peerFocus).waitFor();
  await second.client.page.keyboard.press("Escape");
  await peerList.waitFor({state: "hidden"});
  assert.equal(await reader.pin(post.id, true), "confirmed");

  await action(client);
  await client.choose("Unpin Message");
  const unpin = client.page.getByRole("dialog", {name: "Unpin Message"});
  await unpin.waitFor();
  await rights(pinBit, "0");
  await unpin.waitFor({state: "hidden"});
  await action(client);
  assert.equal(await menu(client, "Unpin Message").count(), 0);
  assert.equal(await menu(client, "Pin Message").count(), 0);
  await client.page.keyboard.press("Escape");
  assert.equal(await reader.pin(post.id, false), "refused");
  assert.ok(host.received.some(request => request.method === "DELETE" && request.path.endsWith("/pins/" + post.id) && request.status === 403));

  await action(second.client);
  await menu(second.client, "Unpin Message").click({modifiers: ["Shift"]});
  await second.client.page.getByRole("img", {name: "Pinned Message"}).waitFor({state: "hidden"});
  console.log("member-pins: menu followed remote changes, rights were revoked and Shift unpinned");

  assert.equal(await owner.pin(post.id, true), "confirmed");
  const ownerList = panel(second.client);
  const listClose = ownerList.getByRole("button", {name: "Close", exact: true});
  await header(second.client).press("Enter");
  const fromList = second.client.page.getByRole("dialog", {name: "Unpin Message", exact: true});
  for (const exit of ["Escape", "Cancel", "Unpin"]) {
    await cross(ownerList).press("Enter");
    await fromList.waitFor();
    await ownerList.waitFor({state: "hidden", timeout: 8000}).catch(() => {
      throw new Error("The list stayed behind the Unpin confirmation");
    });
    if (exit === "Escape") await second.client.page.keyboard.press("Escape");
    else await fromList.getByRole("button", {name: exit, exact: true}).press("Enter");
    await fromList.waitFor({state: "hidden"});
    await listClose.and(peerFocus).waitFor({timeout: 8000}).catch(() => {
      throw new Error("The list did not reopen with focus on Close");
    });
  }
  const empty = ownerList.getByText("No pinned messages yet.");
  await empty.waitFor();
  assert.equal(await owner.pin(post.id, true), "confirmed");
  const removal = Promise.withResolvers();
  second.bridge.faults.pinRemoval = removal.promise;
  try {
    await cross(ownerList).press("Shift+Enter");
    await listClose.and(peerFocus).waitFor({timeout: 8000}).catch(() => {
      throw new Error("Shift+Unpin did not focus Close before sending the write");
    });
  } finally {
    removal.resolve();
    delete second.bridge.faults.pinRemoval;
  }
  await empty.waitFor();
  await listClose.and(second.client.page.locator(":focus")).waitFor();
  assert.equal(await fromList.count(), 0);
  await listClose.press("Escape");
  await ownerList.waitFor({state: "hidden"});
  console.log("member-pins: the list restores focus after Escape, Cancel, Unpin and Shift+Unpin");

  // The worker limits writes. Fill two pages of real pins, waiting when it asks.
  async function make(attempt) {
    for (;;) {
      const answer = await attempt();
      if (!answer.rateLimited) return answer;
      await delay(answer.rateLimited.retryAfterMs + 25);
    }
  }
  let oldest;
  for (let n = 1; n <= 51; n++) {
    const message = await make(() => owner.post("Fixture pin " + n));
    assert.equal(await make(() => owner.pin(message.id, true)), "confirmed");
    oldest ??= message.id;
  }
  await client.row("Fixture pin 51").getByRole("img", {name: "Pinned Message", exact: true}).waitFor();
  await header(client).press("Enter");
  const list = panel(client);
  await list.getByText("Fixture pin 51", {exact: true}).waitFor();
  assert.equal(await list.getByRole("article").count(), 50);
  assert.equal(await list.getByRole("article").first().getByText("Fixture pin 51", {exact: true}).count(), 1);
  const scroller = list.locator(".ic-pins-list");
  await client.eventually(() => list.getByRole("button", {name: "Load more", exact: true}).isEnabled(), true,
    "The first pin page must finish before scrolling");
  await scroller.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await list.getByText("Fixture pin 1", {exact: true}).waitFor();
  assert.equal(await list.getByRole("article").count(), 51);
  await make(() => owner.edit(oldest, "Edited fixture pin 1"));
  await list.getByText("Edited fixture pin 1", {exact: true}).waitFor();
  assert.equal(await list.getByRole("article").count(), 51);
  assert.ok(await scroller.evaluate(node => node.scrollTop > 0));
  assert.equal(await list.getByRole("button", {name: /^Unpin message from /}).count(), 0);
  await scroller.evaluate(node => { node.scrollTop = 0; });
  console.log("member-pins: scrolling loaded all 51 pins");
  await list.screenshot({path: join(results, "member-pins.png"), animations: "disabled"});
  await host.deny(channel, "0", "1024");
  await list.waitFor({state: "hidden"});
  await client.room(room).waitFor({state: "hidden"});
}
