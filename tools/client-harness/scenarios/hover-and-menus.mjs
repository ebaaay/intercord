import assert from "node:assert/strict";

export const title = "Hover toolbar and the message, channel and server menus";
export async function run({client}) {
  await client.discordChannel();
  await client.open();
  await client.write("Menu target");
  const row = client.row("Menu target");
  await row.waitFor();
  const id = (await client.page.locator('[id^="ic-post-"]').filter({hasText: "Menu target"}).getAttribute("id")).slice("ic-post-".length);

  await row.getByRole("article").hover();
  const toolbar = row.getByRole("group").locator("[aria-label]");
  await client.eventually(() => toolbar.evaluateAll(items => items.map(item => item.getAttribute("aria-label"))),
    ["Edit Message", "Reply", "More"], "The toolbar must offer the actions of an own message");

  const open = async target => {
    await target.click({button: "right"});
    return client.menuItems();
  };
  assert.deepEqual(await open(row.getByRole("article")), ["Edit Message", "Reply", "Copy Text", "Delete Message", "Copy Message ID"]);
  await client.closeMenu();
  assert.ok(await client.rows.count(), "Closing a menu must not close the community");
  for (const [item, text] of [["Copy Text", "Menu target"], ["Copy Message ID", id]]) {
    await open(row.getByRole("article"));
    await client.choose(item);
    await client.eventually(() => client.clipboard(), text, item + " must fill the clipboard");
  }

  const items = ["Mark As Read", "Invite to Server", "Pin Channel to Top", "Copy community address", "Mute Channel"];
  assert.deepEqual(await open(client.room("arcade")), items);
  await client.choose("Mute Channel");
  await client.eventually(async () => (await client.roomState("arcade")).muted, true, "Mute must mark the channel");
  const before = await client.rooms();
  assert.ok((await open(client.room("arcade"))).includes("Unmute Channel"), "A muted channel must offer Unmute");
  await client.choose("Pin Channel to Top");
  // Pinning moves the channel to the top of its own category, which starts with nintendo.
  const pinned = before.filter(name => name !== "arcade");
  pinned.splice(before.indexOf("nintendo"), 0, "arcade");
  assert.notDeepEqual(pinned, before);
  await client.eventually(() => client.rooms(), pinned, "Pin must move the channel to the top of its category");
  await open(client.room("arcade"));
  await client.choose("Unmute Channel");
  await client.eventually(async () => (await client.roomState("arcade")).muted, false, "Unmute must clear the mark");

  const server = await open(client.pin());
  for (const item of ["Mark As Read", "Invite to Server", "Remove from sidebar"]) assert.ok(server.includes(item), "Missing " + item);
  await client.closeMenu();
}
