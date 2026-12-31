import assert from "node:assert/strict";
import {run as accessibility} from "./accessibility.mjs";
import {run as discordReturn} from "./discord-return.mjs";
import {run as keyboard} from "./keyboard-only.mjs";

export const title = "Read-only Vencord Web hover, menus, keyboard, axe and Discord return";
export const limit = 300_000;

async function openReader(client) {
  await client.discordChannel();
  await client.open();
  return client.rows.last();
}

const writing = /^(Reply|Edit Message|Delete Message|Attach files|More message options|Send message|Server Settings|Create Channel)$/i;

async function hover({client}) {
  const row = await openReader(client);
  const denied = client.page.getByRole("button", {name: writing}).or(client.page.getByRole("textbox"));
  assert.equal(await denied.count(), 0, "Read-only Web must not offer message writing controls");

  await row.getByRole("article").hover();
  const toolbar = row.getByRole("group").locator("[aria-label]");
  const labels = () => toolbar.evaluateAll(items => items.map(item => item.getAttribute("aria-label")));
  await client.eventually(labels, ["More"], "Read-only hover must offer More");
  await client.page.keyboard.down("Shift");
  try {
    await client.eventually(labels, ["Copy Message ID", "More"], "Shift hover must offer Copy Message ID and More");
  } finally {
    await client.page.keyboard.up("Shift");
  }
  await row.getByRole("group").getByLabel("More", {exact: true}).click();
  assert.deepEqual(await client.menuItems(), ["Copy Text", "Copy Message ID"]);
  await client.closeMenu();
}

async function menus({client}) {
  const row = await openReader(client);
  await row.getByRole("article").click({button: "right"});
  assert.deepEqual(await client.menuItems(), ["Copy Text", "Copy Message ID"]);
  const content = await row.locator('[id^="message-content-"]').innerText();
  assert.ok(content, "The copied message must have text");
  await client.choose("Copy Text");
  await client.eventually(() => client.clipboard(), content, "Copy Text must copy the selected message");

  for (const [target, item] of [[client.room("nintendo"), "Mute Channel"], [client.pin(), "Remove from sidebar"]]) {
    await target.click({button: "right"});
    const items = await client.menuItems();
    // The shortcut can be organized locally. None of these actions may write to the operator.
    assert.ok(items.includes(item) && !items.some(label => writing.test(label)), items.join(", "));
    await client.closeMenu();
  }
}

export async function run({openWeb, operators: [operator]}) {
  await operator.post("nintendo", "First reading fixture");
  await operator.post("nintendo", "Second reading fixture");
  const failures = [];
  for (const [label, work] of [
    ["hover", hover],
    ["menus", menus],
    ["keyboard", web => keyboard(web, "nintendo", true)],
    ["axe", accessibility],
    ["Discord return", discordReturn]
  ]) {
    try {
      await work(await openWeb());
      console.log("Vencord Web pass: " + label);
    } catch (error) {
      failures.push(label + ": " + error.message);
    }
  }
  assert.ok(operator.received.some(request => request.via === "browser") &&
    operator.received.every(request => request.via !== "browser" || request.method === "GET"), "Vencord Web must reach the operator and only read");
  assert.equal(failures.length, 0, failures.join("\n"));
}
