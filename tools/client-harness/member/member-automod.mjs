import assert from "node:assert/strict";
import {join} from "node:path";
import {results} from "../lib/config.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "AutoMod rules and private refusals in two signed-in Vesktop windows";
export const limit = 180_000;
export const operator = startMemberOperator;

export async function run({operators: [host], openSecond, ...owner}) {
  await signIn({...owner, operator: host, actor: "alice"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "bob"});
  const word = "fixtureblockword";
  const notice = "Please use a different word.";
  const {client} = owner;
  const member = second.client;
  const button = (within, name) => within.getByRole("button", {name, exact: true});
  const settings = client.page.getByRole("dialog").filter({hasText: "Server settings"});
  await client.pin().click({button: "right"});
  await client.choose("Server Settings");
  await button(settings, "AutoMod").press("Enter");
  await button(settings, "Create keyword rule").press("Enter");
  await settings.getByRole("textbox", {name: "Keywords", exact: true}).fill(word);
  await settings.getByRole("textbox", {name: "Custom message", exact: true}).fill(notice);
  const saves = () => host.received.filter(row => row.method === "PUT" && row.path.endsWith("/automod"));
  assert.equal(saves().length, 0, "Editing a rule must not write to the host");
  await button(settings, "Save changes").press("Enter");
  await settings.getByText("AutoMod rules saved.", {exact: true}).waitFor();
  await settings.screenshot({path: join(results, "automod-page.png")});
  await client.page.keyboard.press("Escape");

  const posts = () => host.received.filter(row => row.via === second.bridge.via && row.method === "POST" && row.path.endsWith("/channels/general/messages"));
  await member.write(word);
  await member.page.getByRole("alert").filter({hasText: notice}).waitFor();
  assert.equal((await member.composer.innerText()).trim(), word, "AutoMod must keep the refused text in the composer");
  assert.equal(await client.page.getByText(notice, {exact: true}).count(), 0, "Only the author sees the refusal");
  assert.deepEqual(posts().map(row => row.status), [422]);
  assert.equal(await client.rows.getByText(word, {exact: true}).count(), 0);
  const edited = "A revised fixture message";
  await member.composer.press("Control+a");
  await member.page.keyboard.type(edited);
  await member.composer.press("Enter");
  await client.rows.getByText(edited, {exact: true}).waitFor();
  assert.deepEqual(posts().map(row => row.status), [422, 200], "Only the explicit, changed attempt should go through");

  await client.pin().click({button: "right"});
  await client.choose("Server Settings");
  await button(settings, "AutoMod").press("Enter");
  await settings.getByText("Block Custom Words · Enabled", {exact: true}).press("Enter");
  await settings.getByRole("checkbox", {name: "Enabled", exact: true}).uncheck();
  assert.equal(saves().length, 1, "Disabling stays local until Save");
  await button(settings, "Save changes").press("Enter");
  await settings.getByText("AutoMod rules saved.", {exact: true}).waitFor();
  await client.page.keyboard.press("Escape");
  assert.deepEqual(posts().map(row => row.status), [422, 200], "Turning off a rule must not replay the refused post");
  await member.write(word);
  await client.rows.getByText(word, {exact: true}).waitFor();
  assert.deepEqual(posts().map(row => row.status), [422, 200, 200]);
}
