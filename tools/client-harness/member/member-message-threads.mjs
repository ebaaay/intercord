/* global document -- evaluated in the page */
import assert from "node:assert/strict";
import {join} from "node:path";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "A thread starts from a message in a text and an announcement channel, and everybody finds it there";
export const limit = 240_000;
export const operator = (host, options) => startMemberOperator(host, {...options, extraPeople: [["coral", {id: "810000000000000003", username: "coral.reef", global_name: "Coral"}]]});

const room = "arcade-fixture", news = "news-fixture", question = "Who can repair the left flipper?", name = "Flipper repair", first = "I have the parts";
// Without a notice, the next read is at least this far away.
const LIVE_MS = 3500;
const {address, origin, id: community} = acceptanceTarget;

export async function run({operators: [host], openSecond, ...start}) {
  const channel = host.second;
  host.rememberForumData(name, first);
  await host.post(channel, "The fixture owner opens the arcade");
  const {channel: board} = await host.owner.change({action: "create", channel: {name: news, type: "announcement", parent: null}});
  await host.owner.directory();
  await host.post(board, "Closed on Monday");

  await signIn({...start, operator: host, actor: "bob"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "coral"});
  const bob = start.client, coral = second.client;
  for (const client of [bob, coral]) await client.openRoom(room);
  for (const via of [start.bridge.via, second.bridge.via]) await bob.eventually(() =>
    host.events.some(event => event.via === via && event.op === "watching" && event.channel === channel), true, via + " must be connected", 30_000);

  const button = (scope, label) => scope.getByRole("button", {name: label, exact: true});
  const see = (locator, label, state = "visible", timeout = 15_000) => locator.waitFor({state, timeout}).catch(() => { throw new Error(label); });
  const shot = (client, what) => client.page.screenshot({path: join(results, `member-message-threads-${what}.png`), animations: "disabled"});
  const message = (client, text) => client.page.locator(".ic-history li[id^='ic-post-']").filter({hasText: text});
  const thread = (client, label) => client.page.getByRole("region", {name: label + " (thread)", exact: true});
  const card = (client, text, label) => message(client, text).getByRole("button", {name: label});
  const minutes = async where => (await host.owner.native.forumList(host.owner.event, address, origin, community, where, host.owner.visit, {visibility: "public"})).threads[0].thread.autoArchive;
  const threads = where => host.owner.native.forumList(host.owner.event, address, origin, community, where, host.owner.visit, {visibility: "public"})
    .then(({threads}) => threads.map(({thread}) => thread.title));

  // From the toolbar. The answer gets lost once.
  await bob.write(question);
  await message(coral, question).getByRole("article").hover();
  await shot(coral, "toolbar");
  await button(message(coral, question), "Create Thread").click();
  const form = coral.page.getByRole("region", {name: "Create Thread", exact: true});
  await see(form.locator(".ic-thread-source").getByText(question), "The form must show the message");
  const field = form.getByRole("textbox", {name: "Thread Name (Optional)"});
  assert.equal(await field.getAttribute("placeholder"), question);
  assert.equal(await form.getByRole("checkbox").count(), 0, "A thread from a message is public");
  await field.fill(name);
  await form.getByRole("combobox", {name: "Hide After Inactivity"}).press("ArrowDown");
  const hour = coral.page.getByRole("option", {name: "1 Hour", exact: true});
  await see(hour, "The times must open");
  const [left, edge] = [(await hour.boundingBox()).x, (await field.boundingBox()).x];
  assert.ok(Math.abs(left - edge) < 24, `The times must open below their control, not ${Math.round(left - edge)} pixels beside it`);
  await shot(coral, "times");
  await hour.click();
  second.bridge.faults.dropAcknowledgements = 1;
  await coral.composer.click();
  await coral.page.keyboard.type(first);
  await shot(coral, "create");
  await coral.page.keyboard.press("Enter");
  await see(form.getByText(/Couldn’t confirm delivery/), "A lost answer must be reported");
  // The host has it already, and whoever reads the channel finds it at the message.
  await see(card(bob, question, name), "The thread must show at its message without a reload", "visible", LIVE_MS);
  await button(form, "Retry").click();
  await see(thread(coral, name).locator(".ic-message").filter({hasText: first}), "The thread must open with its first message");
  assert.deepEqual(await threads(channel), [name], "The host must have one thread");
  assert.equal(await minutes(channel), 60, "The host must have the chosen time");
  await button(coral.page, "Thread Actions").click();
  await coral.menu.getByRole("menuitem", {name: "Hide After Inactivity"}).hover();
  const week = coral.page.getByRole("menuitemradio", {name: "1 Week", exact: true});
  await see(week, "The menu must offer the same times");
  await shot(coral, "closing");
  await week.click();
  await coral.eventually(() => minutes(channel), 10080, "The menu must change the time");
  await coral.page.keyboard.press("Escape");
  await shot(bob, "card");

  // The message has its thread, so nobody is offered another.
  await message(bob, question).getByRole("article").hover();
  await see(button(message(bob, question), "View Thread"), "The toolbar must lead to the thread");
  assert.equal(await button(message(bob, question), "Create Thread").count(), 0);
  await message(bob, question).getByRole("article").click({button: "right"});
  await see(bob.menu.getByRole("menuitem", {name: "Copy Text", exact: true}), "The message menu must open");
  assert.equal(await bob.menu.getByRole("menuitem", {name: "Create Thread", exact: true}).count(), 0);
  await bob.page.keyboard.press("Escape");
  await card(bob, question, name).click();
  await see(thread(bob, name).locator(".ic-message").filter({hasText: first}), "The card must open the thread");
  await bob.write("Bring them on Friday");
  await see(thread(coral, name).locator(".ic-message").filter({hasText: "Bring them on Friday"}), "The answer must arrive", "visible", 30_000);
  console.log("member-message-threads: one thread from the toolbar after a lost answer, found at its message");

  // From the menu of an announcement, where members can't write.
  for (const client of [bob, coral]) await client.openRoom(news);
  await message(bob, "Closed on Monday").getByRole("article").click({button: "right"});
  await see(bob.menu.getByRole("menuitem", {name: "Create Thread", exact: true}), "The menu must offer a thread");
  await shot(bob, "menu");
  await bob.menu.getByRole("menuitem", {name: "Create Thread", exact: true}).click();
  await see(bob.page.getByRole("region", {name: "Create Thread", exact: true}), "The form must open");
  await bob.write("And on Tuesday?");
  await see(thread(bob, "Closed on Monday").locator(".ic-message").filter({hasText: "And on Tuesday?"}), "The thread must have its message's text as its name");
  await see(card(coral, "Closed on Monday", "Closed on Monday"), "The announcement must show its thread");
  await button(coral.page, "Threads").click();
  const list = coral.page.getByRole("dialog", {name: "Threads", exact: true});
  await see(list.getByRole("button").filter({hasText: "Closed on Monday"}), "The list must have it too");
  assert.equal(await button(list, "Create").count(), 0, "Without a message no thread starts here");
  await coral.page.keyboard.press("Escape");
  console.log("member-message-threads: a thread from the menu of an announcement");

  // Without the rights nobody is offered what the host would refuse.
  const [startPublic, startPrivate, writeIn] = [35n, 36n, 38n].map(bit => 1n << bit);
  await coral.openRoom(room);
  const greeting = message(coral, "The fixture owner opens the arcade");
  await greeting.getByRole("article").hover();
  await see(button(greeting, "Create Thread"), "Starting a thread must be offered");
  await host.deny(channel, "0", String(startPublic));
  await see(button(greeting, "Create Thread"), "Without the right the toolbar must not offer a thread", "hidden");
  await button(coral.page, "Threads").click();
  await button(list, "Create").click();
  const only = coral.page.getByRole("checkbox");
  await coral.eventually(async () => [await only.isChecked(), await only.isDisabled()], [true, true], "Only a private thread may be started");
  await shot(coral, "private-only");
  await coral.page.getByRole("button", {name: "Back to #" + room, exact: true}).click();
  await host.deny(channel, String(startPublic), String(startPublic | startPrivate | writeIn));
  await button(coral.page, "Threads").click();
  await see(list.getByRole("button").filter({hasText: name}), "The thread must still be listed");
  await see(button(list, "Create"), "Without both rights there is nothing to create", "hidden");
  await list.getByRole("button").filter({hasText: name}).click();
  await see(thread(coral, name).locator(".ic-message").filter({hasText: first}), "Everybody may still read it");
  await coral.eventually(() => coral.page.locator('.ic-composer [role="textbox"][contenteditable="true"]').count(), 0, "Nobody may write without the right");
  await shot(coral, "read-only");
  await host.deny(channel, String(startPublic | startPrivate | writeIn), "0");
  await coral.eventually(() => coral.page.locator('.ic-composer [role="textbox"][contenteditable="true"]').count(), 1, "The message box must come back with the right");
  console.log("member-message-threads: the controls follow the rights of the channel");

  // The thread outlives its message.
  const [{id}] = (await host.messages(channel).history()).filter(({content}) => content === question);
  await host.messages(channel).remove(id);
  // The channel in the sidebar leads back to its messages, and the thread keeps what was not sent.
  await coral.composer.click();
  await coral.page.keyboard.type("Half a sentence");
  await coral.openRoom(room);
  await coral.eventually(() => coral.composer.evaluate(node => node === document.activeElement), true, "The message box of the channel must have the focus");
  await see(message(coral, question), "The message must be gone", "hidden");
  assert.equal(await coral.page.getByRole("button", {name}).count(), 0, "Its card must go with it");
  assert.deepEqual(await threads(channel), [name]);
  await button(coral.page, "Threads").click();
  await list.getByRole("button").filter({hasText: name}).click();
  await coral.eventually(() => coral.composer.innerText().then(text => text.trim()), "Half a sentence", "The unsent text must still be there");
}
