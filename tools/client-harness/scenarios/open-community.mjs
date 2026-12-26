import assert from "node:assert/strict";

export const title = "Open a community from a Discord channel";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  const response = await operator.request("check", "/v1/communities/" + await operator.community());
  assert.equal((await response.json()).name, "Retro Games");
  const {channels} = await operator.guild();
  const expected = channels.filter(channel => channel.type !== 4).map(channel => channel.name);
  const shown = await client.page.locator(".ic-channel").allInnerTexts();
  assert.deepEqual(shown.map(text => text.trim()), expected, "Channels must match the operator's order");
}
