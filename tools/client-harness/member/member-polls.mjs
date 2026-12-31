/* global document -- evaluated in the page */
import assert from "node:assert/strict";
import {join} from "node:path";
import {results} from "../lib/config.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Two signed-in members start, answer and end a poll, with lost answers and a right that goes away";
export const limit = 240_000;

const room = "arcade-fixture", sendPolls = String(1n << 49n);
const question = "Which **cabinet** should <@123> repair first?";
const long = "The one with the very long name beside the back door 1", hebrew = "משחק ישן";
// Without a notice, the next read is at least this far away.
const LIVE_MS = 3500;

export async function run({operators: [host], openSecond, ...first}) {
  const channel = host.second;
  await host.post(channel, "The fixture owner opens the arcade");
  await signIn({...first, operator: host, actor: "alice"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "bob"});
  const owner = first.client, member = second.client;
  for (const client of [owner, member]) await client.openRoom(room);
  for (const via of [first.bridge.via, second.bridge.via]) {
    await owner.eventually(() => host.events.some(event => event.via === via && event.op === "watching" && event.channel === channel), true, via + " must be connected", 30_000);
  }

  const button = (scope, name) => scope.getByRole("button", {name, exact: true});
  const plus = client => button(client.page.locator(".ic-composer"), "More message options");
  const dialog = client => client.page.getByRole("dialog", {name: "Create a Poll"});
  const field = (client, name) => dialog(client).getByRole("textbox", {name, exact: true});
  const card = client => client.page.locator(".ic-poll").last();
  const picker = client => client.page.getByRole("dialog", {name: "Add emoji"});
  const polls = async () => (await host.messages(channel).history()).filter(({poll}) => poll);
  const stored = async () => (await polls()).at(-1).poll.answers.map(({count}) => count);
  const votes = client => card(client).locator(".ic-poll-votes").allInnerTexts().then(rows => rows.map(text => text.replace(/\s+/g, " ").trim()));
  const focus = client => client.page.evaluate(() => {
    const {activeElement: node} = document;
    return node?.getAttribute("aria-label") ?? (node?.tagName === "BUTTON" ? node.innerText : node?.getAttribute("role") ?? node?.tagName);
  });
  const see = (locator, label, state = "visible") => locator.waitFor({state}).catch(() => { throw new Error(label); });
  async function start(client) {
    await plus(client).click();
    await client.page.getByRole("menuitem", {name: "Create Poll", exact: true}).click();
    await see(dialog(client), "Create Poll must open the dialog");
    await client.eventually(() => field(client, "Question").evaluate(node => node === document.activeElement), true, "The question must have the focus");
  }

  // Written with the keyboard, as Discord's dialog allows.
  await start(owner);
  const {keyboard} = owner.page;
  await keyboard.type(question);
  await field(owner, "Answer 1").click();
  await keyboard.press("Control+e");
  await see(picker(owner), "Ctrl+E must open the picker");
  await keyboard.press("Escape");
  await see(picker(owner), "Escape must close the picker", "hidden");
  assert.ok(await dialog(owner).isVisible(), "Escape must not close the dialog with the picker");
  await button(dialog(owner), "Add emoji, answer 1").click();
  await see(picker(owner), "The button must open the picker");
  await keyboard.type("pizza");
  await picker(owner).locator('button[data-name="pizza"], [role="gridcell"] button').first().waitFor();
  await keyboard.press("Enter");
  await see(button(dialog(owner), "Update emoji, 🍕, answer 1"), "The emoji must be chosen");
  await owner.eventually(() => focus(owner), "Update emoji, 🍕, answer 1", "The focus must return to the emoji's button");
  await field(owner, "Answer 1").click();
  await keyboard.type("Pizza corner");
  await keyboard.press("Enter");
  await keyboard.type(hebrew);
  await keyboard.press("Enter");
  await owner.eventually(() => focus(owner), "Answer 3", "Enter in the last answer must add one");
  await keyboard.type(long + "2 and more than fits");
  await keyboard.press("Enter");
  await owner.eventually(() => focus(owner), "Answer 4", "Enter must add a fourth answer");
  await button(dialog(owner), "Remove answer 4").click();
  assert.equal((await field(owner, "Answer 3").inputValue()).length, 55, "An answer must stop at 55 characters");
  await dialog(owner).screenshot({path: join(results, "member-polls-dialog.png"), animations: "disabled"});
  await keyboard.press("Escape");
  const sure = owner.page.getByRole("alertdialog", {name: "Are you sure?"});
  await see(sure, "Closing must ask first");
  await button(sure, "Back to editing").click();
  await see(sure, "The question must close", "hidden");
  assert.equal(await field(owner, "Answer 1").inputValue(), "Pizza corner");

  first.bridge.faults.dropAcknowledgements = 1;
  await button(dialog(owner), "Post").click();
  await see(dialog(owner).getByText(/Couldn’t confirm that the poll was posted/), "A lost answer must be reported");
  assert.equal(await field(owner, "Question").inputValue(), question, "The text must stay");
  await button(dialog(owner), "Post").click();
  await see(dialog(owner), "The repeated post must succeed", "hidden");
  await see(card(member), "The poll must arrive live");
  assert.equal((await polls()).length, 1, "The host must have the poll once");
  const [post] = await polls();
  assert.deepEqual(post.poll.answers.map(({text, emoji}) => [text, emoji]), [["Pizza corner", "🍕"], [hebrew, undefined], [(long + "2 and more than fits").slice(0, 55), undefined]]);
  assert.equal(await card(member).locator(".ic-poll-question").innerText(), question, "The question must be plain text");
  const starts = await card(member).locator(".ic-poll-text").evaluateAll(texts => texts.slice(1).map(text => Math.round(text.getBoundingClientRect().left)));
  assert.equal(starts[0], starts[1], "A right-to-left answer must begin where the others do");
  await owner.eventually(() => owner.composer.evaluate(node => node.contains(document.activeElement)), true, "The focus must return to the message box");
  console.log("member-polls: a poll written with the keyboard was posted once after a lost answer");

  // The member chooses with the arrow keys while the owner's vote arrives.
  const radios = card(member).getByRole("radio");
  await radios.first().focus();
  await member.page.keyboard.press("ArrowDown");
  await member.page.keyboard.press("Space");
  await member.eventually(() => radios.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-checked"))), ["false", "true", "false"], "Space must choose the second answer");
  await card(member).screenshot({path: join(results, "member-polls-open.png"), animations: "disabled"});
  await host.messages(channel).vote(post.id, [1]);
  await owner.eventually(() => votes(owner), ["1 vote 100%", "0 votes 0%", "0 votes 0%"], "The owner's vote from another device must arrive live", LIVE_MS);
  await member.eventually(() => card(member).getByText(/^1 vote/).count(), 1, "The number of votes must arrive live", LIVE_MS);
  assert.ok(await radios.nth(1).evaluate(node => node === document.activeElement), "A live change must keep the focus");
  assert.deepEqual(await votes(member), [], "The results must wait for the vote");
  await button(card(member), "Show results").click();
  await member.eventually(() => votes(member), ["1 vote 100%", "0 votes 0%", "0 votes 0%"], "Show results must show them");
  await button(card(member), "Go back to vote").press("Enter");
  await radios.nth(1).click();
  second.bridge.faults.dropAcknowledgements = 1;
  await button(card(member), "Vote").focus();
  await member.page.keyboard.press("Enter");
  await see(member.page.getByText(/Couldn’t confirm your vote/).first(), "A lost answer to a vote must be reported");
  const both = ["1 vote 50%", "1 vote 50%", "0 votes 0%"];
  for (const client of [member, owner]) await client.eventually(() => votes(client), both, "The vote must count once");
  assert.deepEqual(await stored(), [1, 1, 0]);
  await member.eventually(() => focus(member), "Remove Vote", "The focus must stay on the button");
  await member.page.keyboard.press("Enter");
  await member.eventually(stored, [1, 0, 0], "Remove Vote must take it back");
  await member.eventually(() => focus(member), "radio", "The focus must go back to the answers");
  await radios.first().click();
  await button(card(member), "Vote").click();
  await member.eventually(() => votes(member), ["2 votes 100%", "0 votes 0%", "0 votes 0%"], "The new vote must count");
  console.log("member-polls: votes arrived live, a lost answer counted once and the focus stayed");

  await start(member);
  await member.page.keyboard.type("Shall this be refused?");
  await field(member, "Answer 1").fill("Yes");
  await host.deny(channel, "0", sendPolls);
  await see(dialog(member).getByText(/can’t create polls in this channel anymore/), "The lost right must be said");
  assert.equal(await button(dialog(member), "Post").isDisabled(), true);
  assert.equal(await field(member, "Question").inputValue(), "Shall this be refused?");
  await host.deny(channel, sendPolls, "0");
  await member.eventually(() => button(dialog(member), "Post").isEnabled(), true, "The right must come back");
  await member.page.keyboard.press("Escape");
  await button(member.page.getByRole("alertdialog", {name: "Are you sure?"}), "Exit").click();
  await see(dialog(member), "Exit must close the dialog", "hidden");
  assert.equal((await polls()).length, 1);

  const row = client => client.page.locator(`[id="ic-post-${post.id}"]`).getByRole("article");
  await row(member).click({button: "right"});
  assert.ok(!(await member.menuItems()).includes("End Poll Now"), "Only the author may end the poll");
  await member.closeMenu();
  await row(owner).click({button: "right"});
  const items = await owner.menuItems();
  assert.ok(items.includes("End Poll Now") && !items.includes("Edit Message"), "The author must be offered the end and no edit");
  await owner.choose("End Poll Now");
  const confirmation = owner.page.getByRole("alertdialog", {name: "End Poll Now?"});
  await see(confirmation, "Ending must ask first");
  await button(card(member), "Remove Vote").focus();
  await button(confirmation, "Okay").click();
  await see(confirmation, "The question must close", "hidden");
  for (const client of [owner, member]) {
    await client.eventually(() => card(client).getByText("Poll closed", {exact: true}).count(), 1, "Both must see the end", LIVE_MS);
    assert.match(await card(client).locator(".ic-poll-winner").innerText(), /Pizza corner/);
    assert.equal(await card(client).getByRole("button").count(), 0);
  }
  await member.eventually(() => focus(member), "article", "The focus must stay at the message");
  assert.equal((await polls()).at(-1).poll.ended, true);
  await card(member).screenshot({path: join(results, "member-polls-ended.png"), animations: "disabled"});

  await owner.action(owner.page.locator(`[id="ic-post-${post.id}"]`), "Reply");
  await owner.write("The pizza corner it is");
  const quote = member.row("The pizza corner it is").locator(".ic-quote");
  await quote.waitFor();
  assert.ok((await quote.innerText()).replaceAll("\u200b", "").includes(question), "The quote must show the question as text");
  const search = member.page.getByRole("searchbox", {name: /^Search/});
  await search.fill("cabinet");
  await search.press("Enter");
  await see(member.page.locator(".ic-search-results").getByText(/\*\*cabinet\*\*/), "The search must find the question as text");
  console.log("member-polls: the author ended the poll, both saw the winner, and the question stayed text");
}
