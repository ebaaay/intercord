import assert from "node:assert/strict";

export const title = "Open a community from Friends before Discord's server view has loaded";
export const start = "friends";
// Discord preloads this script after a few seconds. Holding it keeps the outcome from depending on speed.
export const holdModule = "guildHeaderRef=";
export async function run({client, session}) {
  await client.discordReady();
  await client.page.getByRole("tab", {name: "Add Friend"}).waitFor({timeout: 30_000});
  assert.match(client.page.url(), /\/channels\/@me$/);
  await client.pin().click();
  // The click must ask for the script or find it on its way. Then the network catches up.
  await client.eventually(async () => session.held.length > 0, true, "Discord's server view script was not requested");
  session.release();
  await client.rows.first().waitFor().catch(() => { throw new Error("The community did not open"); });
  await client.openRoom("nintendo");
}
