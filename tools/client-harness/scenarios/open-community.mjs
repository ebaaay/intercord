import assert from "node:assert/strict";

export const title = "Open a community from a Discord channel";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  const {name, channels, members, roles} = await operator.guild();
  // The pin has another name, so this can only come from the operator.
  assert.equal((await client.page.locator(".ic-guild-header").innerText()).trim(), name, "The header must name the community");
  assert.deepEqual(await client.rooms(), channels.filter(channel => channel.type !== 4).map(channel => channel.name),
    "Channels must match the operator's order");

  // Grouped by the highest hoisted role, then by name, in the color of the highest colored role.
  const ranked = roles.toSorted((a, b) => b.position - a.position);
  const expected = members.map(({user, roles: assigned}) => {
    const own = ranked.filter(role => assigned.includes(role.id));
    // The lab's gray means no color. Such a name has none of its own and takes the theme's.
    const color = own.find(role => role.color)?.color ?? 0xC0C5CE;
    return {name: user.global_name, position: own.find(role => role.hoist)?.position ?? -1,
      color: color === 0xC0C5CE ? "" : `rgb(${color >> 16}, ${color >> 8 & 255}, ${color & 255})`};
  }).sort((a, b) => b.position - a.position || a.name.localeCompare(b.name, "en", {sensitivity: "base"}));
  const shown = () => client.page.locator('.ic-members bdi[class*="username"]').evaluateAll(items => items.map(item => ({name: item.innerText.trim(), color: item.querySelector("[style]")?.style.color ?? ""})));
  await client.eventually(shown, expected.map(({name, color}) => ({name, color})), "The member list must match the operator's");
}
