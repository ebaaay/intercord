export const title = "Escape returns to the Discord conversation";
export async function run({client}) {
  const before = await client.discordChannel();
  const starts = {
    "the server pin": () => client.pin().focus(),
    "a message row": () => client.lastRow.focus(),
    "the composer": () => client.composer.click(),
    "a clicked channel": () => client.openRoom("nintendo")
  };
  // Report every broken start, not only the first.
  const broken = [];
  for (const [name, focus] of Object.entries(starts)) {
    await client.open();
    await focus();
    await client.page.keyboard.press("Escape");
    try {
      await client.closed(before, "Escape from " + name);
    } catch (error) {
      broken.push(error.message);
      // Leave through Discord's own server list, which is a separate way out.
      await client.leaveThroughDiscord();
      await client.closed(before, "A click on a Discord server must close the community");
    }
  }
  if (broken.length) throw new Error(broken.join("\n"));
}
