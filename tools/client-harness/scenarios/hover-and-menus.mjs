import assert from "node:assert/strict";

export const title = "Hover toolbar and the message, channel and server menus";
export async function run({client}) {
  await client.discordChannel();
  await client.open();
  await client.write("Menu target");
  const row = client.row("Menu target");
  await row.waitFor();

  await row.getByRole("article").hover();
  const toolbar = row.getByRole("group").locator("[aria-label]");
  await client.eventually(() => toolbar.evaluateAll(items => items.map(item => item.getAttribute("aria-label"))),
    ["Edit Message", "Reply", "More"], "The toolbar must offer the actions of an own message");

  await row.getByRole("article").click({button: "right"});
  assert.deepEqual(await client.menuItems(), ["Edit Message", "Reply", "Copy Text", "Delete Message", "Copy Message ID"]);
  await client.closeMenu();
  assert.ok(await client.rows.count(), "Closing a menu must not close the community");

  await client.room("nintendo").click({button: "right"});
  assert.deepEqual(await client.menuItems(),
    ["Mark As Read", "Invite to Server", "Pin Channel to Top", "Copy community address", "Mute Channel"]);
  await client.closeMenu();

  await client.pin().click({button: "right"});
  const items = await client.menuItems();
  for (const item of ["Mark As Read", "Invite to Server", "Remove from sidebar"]) assert.ok(items.includes(item), "Missing " + item);
  await client.closeMenu();
}
