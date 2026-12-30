import assert from "node:assert/strict";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Signed-in reactions, the picker, a lost answer and changing rights in Vesktop";

const room = "arcade-fixture", thumb = "👍", heart = "❤️", wave = "👋";
// Without a notice, the next read is at least this far away.
const LIVE_MS = 3500;

export async function run({client, session, bridge, operators: [operator]}) {
  const {page} = client;
  const channel = operator.second;
  const host = operator.messages(channel);
  const post = await host.post("React to the fixture owner");
  const quiet = await host.post("Nobody reacts to this");
  const row = id => page.locator(`li[id="ic-post-${id}"]`);
  const toggle = emoji => row(post.id).locator(`.ic-reactions [role="button"][aria-pressed]:has(img[data-name="${emoji}"])`);
  const picker = page.getByRole("dialog", {name: "Reaction Picker"});
  const sent = () => operator.received.filter(({via, path}) => via === "desktop" && path.endsWith("/@me"));
  const onScreen = () => row(post.id).locator('.ic-reactions [role="button"][aria-pressed]').evaluateAll(buttons => buttons.map(button =>
    [button.querySelector("img")?.dataset.name, Number(button.innerText), button.getAttribute("aria-pressed") === "true"]));
  const stored = async () => ((await host.history()).find(({id}) => id === post.id).reactions ?? []).map(({emoji, count}) => [emoji, count]);
  const shows = async (expected, label, limit) => {
    await client.eventually(onScreen, expected, label, limit);
    assert.deepEqual(await stored(), expected.map(([emoji, count]) => [emoji, count]), label + ", as the host has it");
  };

  await signIn({client, session, operator});
  const opened = operator.events.length;
  await client.openRoom(room);
  await row(post.id).waitFor();
  await client.eventually(() => operator.events.slice(opened).some(({op, channel: name}) => op === "watching" && name === channel), true,
    "The channel must be watched", 30_000);

  await host.react(post.id, thumb, true);
  await shows([[thumb, 1, false]], "The other member's reaction must arrive live", LIVE_MS);
  assert.match(await toggle(thumb).getAttribute("aria-label"), /1 reaction/, "Discord's own label must name the reaction");
  const picture = await toggle(thumb).locator("img").evaluate(image => image.src);
  assert.match(picture, /^https:\/\/discord\.com\/assets\//, "The emoji's picture must be a file of Discord's app");

  await toggle(thumb).click();
  await shows([[thumb, 2, true]], "A click must join the reaction");
  await toggle(thumb).focus();
  await page.keyboard.press("Enter");
  await shows([[thumb, 1, false]], "Enter must take it back");
  assert.ok(await toggle(thumb).evaluate(button => button === button.ownerDocument.activeElement), "The button must keep the focus");
  await page.keyboard.press("Space");
  await shows([[thumb, 2, true]], "Space must join again");
  await host.react(post.id, thumb, false);
  await shows([[thumb, 1, true]], "The other member's withdrawal must arrive live", LIVE_MS);

  const pick = async name => {
    await picker.waitFor();
    await page.keyboard.type(name);
    await picker.locator(`button[data-name="${name}"], [role="gridcell"] button`).first().waitFor();
    await page.keyboard.press("Enter");
    await picker.waitFor({state: "hidden"});
  };
  await client.action(row(post.id).locator(".ic-message"), "Add Reaction");
  await pick("wave");
  await shows([[thumb, 1, true], [wave, 1, true]], "The picker must add a new emoji");
  await row(post.id).locator(".ic-reactions").getByRole("button", {name: "Add Reaction"}).click();
  await picker.waitFor();
  await page.keyboard.press("Escape");
  await picker.waitFor({state: "hidden"});
  await row(post.id).waitFor();
  assert.equal(await page.getByRole("log", {name: "Messages in " + room}).count(), 1, "Escape must close only the picker");

  // Taking back the last reaction with the keyboard must not lose the place in the list.
  await toggle(wave).focus();
  await page.keyboard.press("Enter");
  await shows([[thumb, 1, true]], "A reaction without members must go");
  await client.eventually(() => row(post.id).evaluate(item => {
    const {activeElement} = item.ownerDocument;
    return item.contains(activeElement) ? "message" : `${activeElement?.tagName} ${activeElement?.getAttribute("role")} ${activeElement?.className}`;
  }), "message", "The focus must stay at the message");

  await row(quiet.id).getByRole("article").click({button: "right"});
  await client.choose("Add Reaction");
  await picker.waitFor();
  await page.keyboard.press("Escape");
  await picker.waitFor({state: "hidden"});

  const before = sent().length;
  await host.react(post.id, heart, true);
  await shows([[thumb, 1, true], [heart, 1, false]], "The other member's new emoji must arrive live", LIVE_MS);
  bridge.faults.dropAcknowledgements = 1;
  await toggle(heart).click();
  await page.getByText("Something went wrong").or(page.getByText(/try again/i)).first().waitFor();
  assert.equal(bridge.faults.dropAcknowledgements, 0, "The fault must have been used");
  await shows([[thumb, 1, true], [heart, 2, true]], "After a lost answer the host decides, and nothing counts twice");
  assert.equal(sent().length, before + 1, "Nothing may be sent again by itself");

  const add = row(post.id).locator(".ic-reactions").getByRole("button", {name: "Add Reaction"});
  await operator.deny(channel, "0", "2048");
  await client.eventually(() => client.composer.count(), 0, "Revoking posting must remove the composer");
  await toggle(heart).click();
  await shows([[thumb, 1, true], [heart, 1, false]], "Reactions must go on where the member may not post");
  assert.equal(await add.count(), 1, "Adding an emoji needs no right to post");

  // This host does not say who may add an emoji, so the first refusal does.
  await operator.deny(channel, "2048", "2112");
  await add.click();
  await pick("wave");
  await client.eventually(() => add.count(), 0, "A refused new emoji must take the picker away");
  await shows([[thumb, 1, true], [heart, 1, false]], "A refused reaction must go back");
  await toggle(heart).click();
  await shows([[thumb, 1, true], [heart, 2, true]], "Joining needs no right to add");

  await operator.deny(channel, "2112", "3136");
  await client.eventually(() => page.locator(".ic-reactions").count(), 0, "Losing the channel must remove its reactions");
  assert.equal(await client.room(room).count(), 0, "The channel must be gone");
}
