/* global document -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Open a community and show the operator's channel and member lists";

// The lab supplies a fixed category and channel layout. The role file is ours,
// with positions and assignments deliberately out of order.
const roles = [
  {id: "crew", name: "Repair crew", position: 8, color: "#1432AB", hoist: true, permissions: "0"},
  {id: "badge", name: "Orange badges", position: 16, color: "#E91E63", hoist: false, permissions: "0"},
  {id: "captain", name: "Cabinet captains", position: 12, color: null, hoist: true, permissions: "0"}
];
const assignments = {
  mina: ["crew", "captain", "badge"], nico: ["crew", "captain"], leo: ["crew"], ren: ["crew"],
  sol: [], kit: [], jules: [], pax: [], guest: []
};
const hide = deny => [{type: "role", id: "everyone", allow: "0", deny}];
const visible = [
  "Community", "general", "game-of-the-month", "high-scores",
  "Platforms", "nintendo", "sega", "playstation", "arcade", "retro-pc",
  "Workshop", "hardware", "collections"
];

export async function run({client, operators: [operator]}) {
  const {page} = client;
  const {name, channels} = await operator.guild();
  const denied = channels.filter(channel => ["announcements", "introductions", "Start here"].includes(channel.name));
  assert.deepEqual(denied.map(channel => channel.name), ["Start here", "announcements", "introductions"],
    "Both denied channels must exist in the same category before applying the role file");
  await operator.restart({announcements: hide("1024"), introductions: hide("65536")}, {roles, assignments});

  await client.discordChannel();
  await client.open();
  // The pin has another name, so this can only come from the operator.
  assert.equal((await page.locator(".ic-guild-header").innerText()).trim(), name, "The header must name the community");

  const exposed = await page.evaluate(({names, ids}) => {
    const dom = document.body.cloneNode(true);
    dom.querySelectorAll("script, style").forEach(node => node.remove());
    const labels = [dom.textContent, ...[...dom.querySelectorAll("[aria-label], [title], [placeholder], [alt]")]
      .flatMap(node => ["aria-label", "title", "placeholder", "alt"].map(attribute => node.getAttribute(attribute) ?? ""))];
    return [...names.filter(name => labels.some(label => label.includes(name))),
      ...ids.filter(id => dom.outerHTML.includes(id))];
  }, {
    names: denied.map(channel => channel.name),
    ids: denied.flatMap(({id, intercord_id}) => intercord_id ? [id, "ic-channel-" + intercord_id] : [id])
  });
  assert.deepEqual(exposed, [], "Denied channel and emptied category names and IDs must be absent from the page");
  const channelRows = page.locator('nav').filter({has: page.locator(".ic-guild-header")})
    .locator('.ic-channel, [data-list-item-id^="intercord-channels___"]:not([data-list-item-id*="___ic-channel-"])');
  await client.eventually(async () => (await channelRows.allInnerTexts()).map(text => text.trim()),
    visible, "Category headings and channels must follow the operator's layout");

  // The highest role is colored but not hoisted. The next one hoists
  // without supplying a color. Nico takes his color from the third role.
  const namesAndGroups = () => page.locator('.ic-members :is([class*="membersGroup_"], bdi[class*="username_"])')
    .evaluateAll(items => items.map(item => [
      item.innerText.trim().replace(/^.+?, \d+ members?\s+/, "").replace(/\s*[—–]\s*/g, " — ").replace(/\s+/g, " "),
      item.querySelector("[style]")?.style.color ?? ""
    ]));
  const blue = "rgb(20, 50, 171)";
  await client.eventually(namesAndGroups, [
    ["Cabinet captains — 2", ""], ["Mina", "rgb(233, 30, 99)"], ["Nico", blue],
    ["Repair crew — 2", ""], ["Leo", blue], ["Ren", blue],
    ["Members — 5", ""], ["Jules", ""], ["kitkat", ""], ["Lab guest", ""], ["pixelpax", ""], ["Solstice", ""]
  ], "Member headings, order and name colors must match the role file");

  await page.locator(".ic-members").getByText("Mina", {exact: true}).click();
  const dialog = page.getByRole("dialog", {name: "Mina", exact: true});
  await dialog.waitFor();
  const pills = dialog.getByText(/^(Orange badges|Cabinet captains|Repair crew)$/);
  assert.deepEqual(await pills.allTextContents(), ["Orange badges", "Cabinet captains", "Repair crew"],
    "The member's roles must appear in descending position order");
}
