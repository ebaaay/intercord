import assert from "node:assert/strict";

export const title = "The channel menu opens after a Discord thread's menu";
// Discord runs the code of each channel menu on first use, and Vencord spends a patch on the first match.
export async function run({client}) {
  await client.discordChannel();
  await client.discordThread().click({button: "right"});
  assert.ok((await client.menuItems()).length > 0);
  const id = await client.menu.first().getAttribute("id");
  assert.match(id, /^thread-context/, "This must be Discord's thread menu");
  await client.closeMenu();

  await client.open();
  await client.room("nintendo").click({button: "right"});
  assert.deepEqual(await client.menuItems(),
    ["Mark As Read", "Invite to Server", "Pin Channel to Top", "Copy community address", "Mute Channel"]);
}
