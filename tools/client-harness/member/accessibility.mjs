import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {audit} from "../scenarios/accessibility.mjs";
import {approveSignIn, joinIfOffered} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Axe compares signed-in Vesktop member surfaces with Discord";

export async function run({client, session, operators: [operator]}) {
  const forum = "accessibility-forum";
  const created = await operator.owner.change({action: "create", channel: {
    name: forum, parent: null, type: "forum",
    forum: {guidelines: "Describe your question.", tags: [{id: "tag-" + randomUUID(), name: "Question", required: false, restricted: false}]}
  }});
  assert.equal(created.state, "saved", "The fixture must create a real forum (" + created.state + ")");
  const general = (await operator.owner.directory()).channels.find(channel => channel.name === "general");
  await operator.post(general.id, "Member accessibility fixture");

  const {page} = client;
  const {scan, surface, menu, modal, invite, finish} = await audit(client);
  const heading = name => page.getByRole("heading", {name, exact: true});
  const button = name => page.getByRole("button", {name, exact: true});
  const actor = "alice";
  await client.pin().click();
  // Wait for the pin tooltip's exit animation. This Discord tooltip has no role.
  const pinLabel = await client.pin().getAttribute("aria-label");
  assert.ok(pinLabel, "The community shortcut must have a label");
  await button("Sign in to join").hover();
  await page.getByText(pinLabel, {exact: true}).waitFor({state: "hidden"});
  await scan("sign-in consent");
  await approveSignIn({client, session, operator, actor, async beforeApproval() {
    await heading("Signing in").waitFor();
    await scan("sign-in waiting");
  }});
  await joinIfOffered(client, actor);
  await client.rows.first().waitFor();
  await page.locator(".ic-history").hover({position: {x: 5, y: 5}});
  await page.getByRole("tooltip").waitFor({state: "hidden"});
  await scan("channel list and messages");

  const member = page.locator("[data-ic-member]").first();
  if (!await member.isVisible()) await button("Show Member List").click();
  const popout = page.locator(".ic-member-popout");
  await surface("member popout", async () => {
    await member.click();
    await popout.waitFor();
  }, ".ic-member-popout", async () => {
    if (!await popout.isVisible()) return;
    await page.keyboard.press("Escape");
    await popout.waitFor({state: "hidden"});
  });
  await menu("channel menu", client.room("general"));
  await menu("message menu", client.lastRow);
  await modal("server settings", async () => {
    await client.pin().click({button: "right"});
    await client.choose("Server Settings");
    await page.getByLabel("Server name").waitFor();
  });
  await invite("general", {checkChoices: true});
  await surface("forum", async () => {
    await client.room(forum).click();
    await page.getByRole("textbox", {name: "New thread title", exact: true}).waitFor();
  }, ".ic-forum-scroller");
  await finish();
}
