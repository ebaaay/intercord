/* global document -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Leaving Intercord restores the conversation, draft, focus and Discord menus, with native scroll comparison";

export async function run({client}) {
  const before = await client.discordChannel();
  const message = client.page.getByText("Invented Discord message 50", {exact: true});
  await message.waitFor({state: "attached"});
  const scroll = top => message.evaluate((node, target) => {
    const scroller = node.closest('[class*="messagesWrapper"]')?.querySelector('[class*="scroller"]');
    if (!scroller) throw new Error("Discord transcript has no scroller");
    if (target !== null) scroller.scrollTop = target;
    return {top: scroller.scrollTop, max: scroller.scrollHeight - scroller.clientHeight};
  }, top);
  await client.composer.click();
  const draft = "A draft that stays in Discord";
  await client.page.keyboard.type(draft);
  const text = () => client.composer.innerText();
  await client.eventually(text, draft, "The Discord draft must be present before opening Intercord");
  const {max} = await scroll(null);
  assert.ok(max > 20, "The Discord transcript must be scrollable");
  const position = Math.floor(max / 2);
  const discordMenu = async () => {
    await client.page.getByRole("article").last().click({button: "right"});
    const items = await client.menuItems();
    assert.ok(items.includes("Copy Text"), "Discord's own message menu must offer Copy Text");
    await client.closeMenu();
    return items;
  };
  const menu = await discordMenu();
  const setPosition = async () => {
    await scroll(position);
    await client.eventually(async () => (await scroll(null)).top, position, "The Discord transcript must start midway");
  };
  await setPosition();
  await client.openFriends();
  await client.leaveThroughDiscord();
  await client.closed(before, "Discord must return to its original conversation from Friends");
  await message.waitFor({state: "attached"});
  const baseline = (await scroll(null)).top;
  console.log(`Discord's Friends round trip moved the transcript from ${position} to ${baseline}`);

  await client.composer.click();
  assert.ok(await client.composer.evaluate(node => node === document.activeElement), "The Discord composer must start focused");
  await setPosition();
  const title = await client.page.title();
  await client.open();
  // Discord's own form, "#channel | Server". Without one, its desktop app has an empty page title.
  const sidebar = client.page.locator('[data-ic-slot="sidebar"]');
  const label = async (locator, end) => (await locator.first().getAttribute("aria-label")).replace(/^unread, /, "").replace(end, "");
  const own = `#${await label(sidebar.locator('[aria-current="page"]'), / \([^)]*channel\)$/)} | ${await label(sidebar.locator("nav"), / \(server\)$/)}`;
  await client.eventually(async () => (await client.page.title()).replace(/^Discord \| /, ""), own,
    "The page title must name the open channel and community");
  await client.page.keyboard.press("Escape");
  const checks = await Promise.allSettled([
    client.closed(before, "Returning must restore the original Discord conversation"),
    client.eventually(async () => await message.count() === 1 &&
      [position, baseline].includes((await scroll(null)).top), true,
      `Returning must preserve scroll ${position} or match Discord's own result ${baseline}`),
    client.eventually(() => client.page.title(), title, "Returning must restore Discord's page title"),
    client.eventually(async () => await client.composer.count() === 1 && await text(), draft, "Returning must restore the Discord draft"),
    client.eventually(() => client.page.locator('[data-ic-slot="page"] [role="textbox"]:focus').count(), 1,
      "Returning must focus the Discord composer")
  ]);
  const failures = checks.flatMap(result => result.status === "rejected" ? [result.reason.message] : []);
  assert.equal(failures.length, 0, failures.join("\n"));
  assert.deepEqual(await discordMenu(), menu, "Returning must restore Discord's own message menu");
}
