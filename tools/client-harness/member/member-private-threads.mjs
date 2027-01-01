/* global document -- evaluated in the page */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {api, sessionOf} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "A private thread is there for its members only, from the first message to the removal, beside an outsider who learns nothing";
export const limit = 300_000;
export const operator = (host, options) => startMemberOperator(host, {...options, extraPeople: [
  ["coral", {id: "810000000000000003", username: "coral.reef", global_name: "Coral"}],
  ["delta", {id: "810000000000000004", username: "delta.blue", global_name: "Delta"}]
]});

const room = "arcade-fixture", name = "Pinball repair crew", secret = "The spare key is under the third cabinet";
const view = "1024", missing = "/threads/thread-1";
// Without a notice, the next read is at least this far away.
const LIVE_MS = 3500;
const {address, origin, id: community} = acceptanceTarget;

export async function run({operators: [host], openSecond, ...first}) {
  const channel = host.second, place = [address, origin, community, channel];
  host.rememberForumData(name, secret);
  await host.post(channel, "The fixture owner opens the arcade");

  // Delta stays outside from the first to the last step, with a client that asks for every notice.
  const outsider = await host.openMember("delta"), heard = [], key = randomUUID();
  const listening = (async () => {
    let notice = await outsider.native.watchDirectory(outsider.event, key, outsider.visit, origin, community, {reads: true, unread: true, threads: true});
    while (notice !== "closed" && notice !== "revoked") {
      heard.push(notice);
      notice = await outsider.native.nextDirectoryUpdate(outsider.event, key);
    }
  })();
  const asked = (method, ...args) => outsider.native[method](outsider.event, ...place, ...args);

  await signIn({...first, operator: host, actor: "bob"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "coral"});
  const bob = first.client, coral = second.client;
  for (const client of [bob, coral]) await client.openRoom(room);
  for (const via of [first.bridge.via, second.bridge.via]) await bob.eventually(() =>
    host.events.some(event => event.via === via && event.op === "watching" && event.channel === channel), true, via + " must be connected", 30_000);

  const button = (scope, label) => scope.getByRole("button", {name: label, exact: true});
  const see = (locator, label, state = "visible") => locator.waitFor({state}).catch(() => { throw new Error(label); });
  const list = client => client.page.getByRole("dialog", {name: "Threads", exact: true});
  const openList = client => button(client.page, "Threads").click();
  const thread = (client, title = name) => client.page.getByRole("region", {name: title + " (thread)", exact: true});
  const row = (client, title = name) => list(client).getByRole("button").filter({hasText: title});
  const message = (client, text) => thread(client).locator(".ic-message").filter({hasText: text});
  const people = client => client.page.locator(".ic-members [data-ic-member]").allInnerTexts().then(names => names.map(text => text.trim()).toSorted());
  const menu = async (client, item) => {
    await button(client.page, "Thread Actions").click();
    await client.page.getByRole("menuitem", {name: item, exact: true}).click();
  };
  const absent = async (client, label, values = [name, secret]) => {
    await client.eventually(async () => (await memberPageState(client.page, {absent: values})).hasData, false, label, LIVE_MS);
  };
  const frames = (via, after = 0) => host.events.slice(after).filter(event => event.via === via && ("thread" in event || event.op === "thread"));
  const {members} = await host.owner.directory();
  const {name: self} = members.find(({id, name}) => ![host.owner.memberId, outsider.memberId].includes(id) && name !== "Coral");
  const posted = () => host.owner.native.forumList(host.owner.event, ...place, host.owner.visit, {visibility: "private"});

  // A lost answer, and then one thread and not two.
  await openList(bob);
  await see(list(bob).getByText("There are no threads."), "An empty channel must say so");
  await button(list(bob), "Create").click();
  const form = bob.page.getByRole("region", {name: "Create Thread", exact: true});
  await form.getByRole("textbox", {name: "Thread Name"}).fill(name);
  await form.getByText("Only people you invite and moderators can see", {exact: true}).click();
  await bob.eventually(() => form.getByRole("checkbox").isChecked(), true, "The box must be ticked");
  await see(form.getByText("You can invite new people by @mentioning them."), "A private thread must say how to invite");
  first.bridge.faults.dropAcknowledgements = 1;
  await bob.composer.click();
  await bob.page.keyboard.type(secret);
  await bob.page.screenshot({path: join(results, "member-private-threads-create.png"), animations: "disabled"});
  await bob.page.keyboard.press("Enter");
  await see(form.getByText(/Couldn’t confirm delivery/), "A lost answer must be reported");
  await button(form, "Retry").click();
  await see(message(bob, secret), "The thread must open with its first message");
  const {threads: [{thread: made}], ...rest} = await posted();
  assert.deepEqual([rest.nextCursor, made.title, made.visibility], [null, name, "private"], "The host must have one thread");
  host.rememberForumData(made.id, made.starterId);
  assert.deepEqual(await people(bob), [self], "Only its author may be in it");
  const own = "/threads/" + made.id;
  console.log("member-private-threads: a private thread was started once after a lost answer");

  // The outsiders. An answer about the thread must be that of a thread that never was.
  const answer = async (token, path, method, body) => {
    const response = await api(host, token, path, method, body);
    return [response.status, await response.text()];
  };
  async function knowsNothing(token, label) {
    for (const [path, method, body] of [["?limit=50"], ["/members"], ["/members/@me", "DELETE", {requestId: "r"}], ["/messages", "POST", {nonce: "n", content: "Let me in"}],
      ["", "PATCH", {nonce: "n", archived: true}]]) {
      const [real, never] = [await answer(token, own + path, method, body), await answer(token, missing + path, method, body)];
      assert.deepEqual([real[0], real], [404, never], `${label}: ${method ?? "GET"} ${path} must say the same as for a missing thread`);
    }
    const [status, text] = await answer(token, `/forums/${channel}/threads?visibility=private`);
    assert.deepEqual([status, JSON.parse(text)], [200, {threads: [], nextCursor: null}], label + " must have no private threads");
  }
  await knowsNothing(sessionOf(host, second.bridge.via), "Coral");
  await openList(coral);
  await see(list(coral).getByText("There are no threads."), "Somebody outside must see no thread");
  await coral.page.keyboard.press("Escape");
  await absent(coral, "Nothing of the thread may reach somebody outside");
  assert.deepEqual(frames(second.bridge.via), [], "No notice may reach somebody outside");

  // Invited with the picker. The answer gets lost once.
  await button(bob.page, "Add Members").click();
  const picker = bob.page.getByRole("dialog", {name: "Add Members", exact: true});
  await picker.getByRole("textbox", {name: "Search members"}).fill("cor");
  await bob.eventually(() => picker.getByRole("button").allInnerTexts(), ["Coral"], "The picker must find the member");
  await bob.page.screenshot({path: join(results, "member-private-threads-add.png"), animations: "disabled"});
  first.bridge.faults.dropAcknowledgements = 1;
  await button(picker, "Coral").click();
  await see(picker.getByRole("alert").getByText(/Couldn’t confirm the change/).or(picker.getByText("Nobody else here has this name.")).first(), "A lost answer must be reported or settled by the list");
  await bob.eventually(() => people(bob), ["Coral", self].toSorted(), "The member list must show who came in");
  await bob.page.keyboard.press("Escape");
  await see(button(coral.page, "Threads (new messages)"), "The invited member must see that there is something new");
  // The row's label is on an empty layer above it.
  await see(coral.page.locator(`[aria-label="new messages in a thread, ${room} (text channel)"]`), "The channel must be marked too", "attached");
  await button(coral.page, "Threads (new messages)").click();
  await see(row(coral).getByRole("img", {name: "New messages"}), "The thread must be marked in the list");
  await coral.page.screenshot({path: join(results, "member-private-threads-list.png"), animations: "disabled"});
  await row(coral).click();
  await see(message(coral, secret), "The invited member must read the thread");
  await see(button(coral.page, "Threads (new messages)"), "Reading must take the mark away", "hidden");
  await coral.write("On my way with the tools");
  await bob.eventually(() => message(bob, "On my way with the tools").count(), 1, "The answer must arrive live", LIVE_MS);
  await coral.page.screenshot({path: join(results, "member-private-threads-open.png"), animations: "disabled"});
  console.log("member-private-threads: an invited member saw the mark, read and answered live");

  // A lost connection, and a message that no notice announces.
  const wire = () => host.desktopSockets(second.bridge.via).find(socket => socket.readyState === socket.OPEN), before = wire();
  before.terminate();
  await bob.write("Said while the line was down");
  await coral.eventually(() => message(coral, "Said while the line was down").count(), 1, "The thread must be read again after the connection", 30_000);
  await coral.eventually(() => !!wire() && wire() !== before, true, "The client must connect again", 30_000);

  // The author closes it, and an answer opens it again. The owner locks it.
  await menu(bob, "Close Thread");
  await see(thread(coral).getByText("This thread is archived. You can send a message to unarchive it."), "Everybody must see that it is closed");
  await coral.write("One more thing");
  await see(thread(bob).getByText(/This thread is archived/), "An answer must open it again", "hidden");
  const moderate = changes => host.owner.native.forumUpdate(host.owner.event, ...place, made.id, {nonce: randomUUID(), ...changes}, host.owner.visit);
  await moderate({locked: true});
  for (const client of [bob, coral]) {
    await see(thread(client).getByText("This thread has been locked. Only moderators can send messages."), "Everybody must see the lock");
    assert.equal(await client.page.locator(".ic-composer").count(), 0, "Nobody may write in a locked thread");
  }
  await moderate({locked: false, invitable: false});
  await see(coral.page.locator(".ic-composer"), "The message box must come back");
  await see(button(coral.page, "Add Members"), "Only the author may invite now", "hidden");
  await see(button(bob.page, "Add Members"), "The author must still be able to invite");
  await moderate({invitable: true});
  await see(button(coral.page, "Add Members"), "Every member may invite again");
  console.log("member-private-threads: closed, reopened, locked and restricted for both");

  // Removed while it is open and a text is half written.
  await coral.composer.click();
  await coral.page.keyboard.type("A text that was never sent");
  await bob.page.locator(".ic-members [data-ic-member]").filter({hasText: "Coral"}).click({button: "right"});
  await bob.page.getByRole("menuitem", {name: "Remove Coral from Thread", exact: true}).click();
  const sure = bob.page.getByRole("alertdialog", {name: "Remove from Thread?"});
  await see(sure, "Removing must ask first");
  // A menu is outside the view and has the focus.
  await message(coral, secret).getByRole("article").click({button: "right"});
  await see(coral.menu.getByRole("menuitem", {name: "Copy Text", exact: true}), "The message menu must open");
  await button(sure, "Remove").click();
  await see(coral.menu, "No menu may keep a message of the thread", "hidden");
  await absent(coral, "Nothing of the thread may stay on the screen of somebody who lost it", [name, secret, "On my way with the tools", "A text that was never sent"]);
  await see(coral.page.getByRole("log", {name: "Messages in " + room}), "The channel must be back");
  await coral.eventually(() => coral.page.evaluate(() => document.activeElement !== document.body), true, "The focus must not get lost");
  await bob.eventually(() => people(bob), [self], "The member list must follow");
  const after = host.events.length;
  await bob.write("She is gone now");
  await see(message(bob, "She is gone now"), "The author must go on");
  await knowsNothing(sessionOf(host, second.bridge.via), "A removed member");
  await new Promise(resolve => setTimeout(resolve, LIVE_MS));
  assert.deepEqual(frames(second.bridge.via, after), [], "A removed member may hear nothing more");
  await absent(coral, "Nothing may come back", [name, secret, "She is gone now"]);
  await coral.page.screenshot({path: join(results, "member-private-threads-removed.png"), animations: "disabled"});
  console.log("member-private-threads: a removed member lost the view, the text and every notice");

  // A mention invites, and the member leaves by themselves.
  await bob.composer.click();
  await bob.page.keyboard.type("Come back @cor");
  await bob.page.getByRole("listbox", {name: /^Members/}).waitFor();
  await bob.page.keyboard.press("Tab");
  await bob.page.keyboard.press("Enter");
  await see(button(coral.page, "Threads (new messages)"), "A mention must invite");
  await button(coral.page, "Threads (new messages)").click();
  await row(coral).click();
  await see(message(coral, "Come back @Coral"), "The mention must show the name");
  await menu(coral, "Leave Thread");
  await absent(coral, "Leaving must close the thread");
  await bob.eventually(() => people(bob), [self], "The others must see who left");
  await openList(coral);
  await see(list(coral).getByText("There are no threads."), "The list must be empty again");

  // A public thread is there for everybody.
  await button(list(coral), "Create").click();
  await coral.page.getByRole("textbox", {name: "Thread Name"}).fill("High scores");
  await coral.composer.click();
  await coral.page.keyboard.type("Post yours here");
  await coral.page.keyboard.press("Enter");
  await see(thread(coral, "High scores").locator(".ic-message").filter({hasText: "Post yours here"}), "The public thread must open");
  const open = await asked("forumList", outsider.visit, {visibility: "public"});
  assert.deepEqual(open.threads.map(({thread}) => thread.title), ["High scores"]);

  // The channel goes away with the thread open.
  await host.deny(channel, "0", view);
  await absent(bob, "A hidden channel must take its thread along");
  await host.deny(channel, view, "0");

  // What Delta learned all along.
  await outsider.directory();
  assert.equal(await asked("forumThread", made.id, outsider.visit), "missing");
  assert.equal(await asked("threadMembers", made.id, outsider.visit), "missing");
  assert.deepEqual((await asked("forumList", outsider.visit, {visibility: "private"})).threads, []);
  outsider.native.unwatchDirectory(outsider.event, key);
  await listening;
  assert.ok(heard.length > 1, "The outsider must have been connected");
  assert.ok(!JSON.stringify(heard).includes("thread"), "The outsider may hear of no thread");
  assert.ok(!heard.some(notice => typeof notice === "object" && "unread" in notice), "Nothing in a thread may count as a message of the channel");
  assert.deepEqual(frames("fixture owner"), [], "No frame to an outsider may name a thread");
  console.log("member-private-threads: the outsider saw, heard and counted nothing");
}
