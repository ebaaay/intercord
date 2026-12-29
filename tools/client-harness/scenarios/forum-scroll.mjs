/* global document, getComputedStyle -- evaluated in the page */
import assert from "node:assert/strict";
import {inventForum} from "../lib/member.mjs";

export const title = "Scroll a forum's threads and a long thread";
const forum = inventForum({room: "hardware", threads: 40, replies: 120});
export const {extend} = forum;

// Only elements that a person can scroll count. Discord clips the chat area around ours.
const state = page => page.evaluate(() => {
  const box = document.querySelector(".ic-forum-scroller");
  return {
    top: Math.round(box.scrollTop), room: box.scrollHeight - box.clientHeight, height: box.clientHeight,
    scrolls: /^(?:auto|scroll)$/.test(getComputedStyle(box).overflowY)
  };
});
// Whether an element is really on screen, not clipped or covered.
const visible = locator => locator.evaluate(element => {
  const {left, top, width, height} = element.getBoundingClientRect();
  const hit = document.elementFromPoint(left + width / 2, top + height / 2);
  return !!hit && (element === hit || element.contains(hit) || hit.contains(element));
});

export async function run({client}) {
  const {page} = client;
  await client.discordChannel();
  await client.dismissKeyboardHelp();
  await client.signIn();
  await client.room("hardware").click();
  const threads = page.locator(".ic-forum-thread");
  await threads.first().waitFor();
  assert.equal(await threads.count(), 40);

  async function wheel(delta) {
    await page.locator(".ic-forum-scroller").hover();
    await page.mouse.wheel(0, delta);
  }
  const atEnd = async () => { const {top, room} = await state(page); return room - top < 2; };

  let now = await state(page);
  assert.ok(now.scrolls && now.room > now.height, "40 threads must not fit and must scroll");
  assert.equal(await visible(threads.last()), false);
  // Many small steps, as a touchpad sends them, then a wheel.
  for (let step = 0; step < 5; step++) await wheel(8);
  await client.eventually(async () => (await state(page)).top, 40, "A touchpad must scroll the threads");
  await wheel(20_000);
  await client.eventually(atEnd, true, "The wheel must reach the last thread");
  assert.equal(await visible(threads.last()), true);
  await threads.last().click();

  const row = text => page.locator(".ic-forum-message").filter({has: page.getByText(text, {exact: true})});
  const box = page.getByLabel("Reply to thread");
  await row("Invented reply 120").waitFor();
  now = await state(page);
  assert.equal(now.top, 0, "A thread opens at its start");
  assert.ok(now.scrolls && now.room > now.height, "50 replies must not fit and must scroll");
  for (const [name, control] of [["the way back", page.getByRole("button", {name: "Back to threads"})], ["the reply box", box]])
    assert.equal(await visible(control), true, name + " must be in sight");

  // Read a little below the first loaded reply, then load the ones above it.
  await wheel(300);
  await client.eventually(async () => (await state(page)).top, 300, "The wheel must scroll the thread");
  const place = async text => Math.round((await row(text).boundingBox()).y);
  for (const [reply, count] of [[74, 101], [24, 121]]) {
    const before = await place("Invented reply " + reply);
    const older = page.getByRole("button", {name: "Load older replies"});
    await older.evaluate(button => button.focus({preventScroll: true}));
    await page.keyboard.press("Enter");
    await client.eventually(() => page.locator(".ic-forum-message").count(), count, "Older replies must load");
    assert.ok(Math.abs(await place("Invented reply " + reply) - before) <= 1, `Reply ${reply} moved from ${before} to ${await place("Invented reply " + reply)}`);
    assert.equal(await older.evaluate(button => button === document.activeElement), true, "The button must keep focus");
  }

  // A reply from someone else moves nothing here, and is followed at the end.
  const reading = (await state(page)).top;
  forum.push("thread-40", "Pushed while reading");
  await row("Pushed while reading").waitFor();
  assert.equal((await state(page)).top, reading);
  await box.click();
  // After a click, Discord's first Tab only turns its keyboard mode on. Focus stays where it is.
  await page.keyboard.press("Tab");
  await client.eventually(() => page.evaluate(() => document.documentElement.classList.contains("keyboard-mode")), true, "Tab must turn the keyboard mode on");
  await page.keyboard.press("Shift+Tab");
  await client.eventually(() => page.evaluate(() => !!document.activeElement.closest(".ic-forum-messages")), true, "Shift+Tab must reach the messages");
  await page.keyboard.press("End");
  await client.eventually(() => visible(row("Pushed while reading")), true, "End must show the newest reply");
  await wheel(20_000);
  await client.eventually(atEnd, true, "The wheel must reach the end");
  forum.push("thread-40", "Pushed at the end");
  await row("Pushed at the end").waitFor();
  await client.eventually(() => visible(row("Pushed at the end")), true, "A reader at the end must see a new reply");

  await wheel(-20_000);
  await client.eventually(async () => (await state(page)).top, 0, "The wheel must reach the start");
  await box.fill("Reply from the harness");
  await page.getByRole("button", {name: "Reply", exact: true}).click();
  await row("Reply from the harness").waitFor();
  await client.eventually(() => visible(row("Reply from the harness")), true, "One's own reply must come into view");
  await client.eventually(() => box.evaluate(element => element === document.activeElement), true, "The reply box must have focus again");

  // Discord cancels these keys on the whole page. They must also work from the reply box.
  const bottom = (await state(page)).top;
  await page.keyboard.press("PageUp");
  await client.eventually(async () => (await state(page)).top < bottom - 200, true, "Page Up must scroll the replies");
  await page.keyboard.press("PageDown");
  await client.eventually(atEnd, true, "Page Down must scroll back");
  await row("Reply from the harness").locator("p").click({clickCount: 3});
  assert.match(await page.evaluate(() => String(document.getSelection())), /Reply from the harness/, "A reply must be selectable");

  // At 200 % zoom a window can be this small. Replies and the reply button must both stay within reach.
  const size = page.viewportSize();
  // In a narrow window the member list covers the chat, as in a text channel, so a person closes it.
  await page.getByRole("button", {name: "Hide Member List"}).click();
  await page.setViewportSize({width: 470, height: 250});
  assert.ok((await state(page)).height >= 40, "Some of the replies must stay in view");
  const send = page.getByRole("button", {name: "Reply", exact: true});
  await send.scrollIntoViewIfNeeded();
  assert.equal(await visible(send), true, "The reply button must not be covered");
  // The button is disabled while the box is empty, so compare the places instead of hit testing its edges.
  const whole = () => send.evaluate(button => {
    const own = button.getBoundingClientRect(), footer = button.closest(".ic-forum-footer").getBoundingClientRect();
    return own.top >= footer.top && own.bottom <= footer.bottom;
  });
  assert.equal(await whole(), true, "The whole reply button must be within reach");
  await page.setViewportSize(size);

  await page.getByRole("button", {name: "Back to threads"}).click();
  await threads.last().waitFor();
  await client.eventually(() => threads.last().evaluate(element => element === document.activeElement), true, "Back must return to the thread");
  assert.equal(await visible(threads.last()), true);

  // The same keys in a text channel.
  await page.setViewportSize({width: 1400, height: 420});
  await client.openRoom("general");
  const messages = () => page.evaluate(() => document.querySelector(".ic-history").firstElementChild.scrollTop);
  await client.eventually(async () => await messages() > 100, true, "The channel must open at its end");
  const end = await messages();
  await client.composer.click();
  await page.keyboard.press("PageUp");
  await client.eventually(async () => await messages() < end - 100, true, "Page Up must scroll the messages");
}
