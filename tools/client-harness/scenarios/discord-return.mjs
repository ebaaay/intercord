/* global document -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Leaving Intercord restores the Discord conversation, scroll, draft and focus";

export async function run({client}) {
  const before = await client.discordChannel();
  await client.page.getByText("Invented Discord message 50", {exact: true}).waitFor({state: "attached"});
  const scroller = client.page.locator('[data-ic-slot="page"] [class*="messagesWrapper_"] [class^="scroller_"]:not(.ic-scroller)');
  const scroll = top => scroller.evaluate((scroller, target) => {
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
  await scroll(position);
  await client.eventually(async () => (await scroll(null)).top, position, "The Discord transcript must start midway");
  assert.ok(await client.composer.evaluate(node => node === document.activeElement), "The Discord composer must start focused");

  await client.open();
  await client.page.keyboard.press("Escape");
  const checks = await Promise.allSettled([
    client.closed(before, "Returning must restore the original Discord conversation"),
    client.eventually(async () => await scroller.count() === 1 && (await scroll(null)).top, position, "Returning must restore the Discord scroll position"),
    client.eventually(async () => await client.composer.count() === 1 && await text(), draft, "Returning must restore the Discord draft"),
    client.eventually(() => client.page.locator('[data-ic-slot="page"] [role="textbox"]:focus').count(), 1,
      "Returning must focus the Discord composer")
  ]);
  const failures = checks.flatMap(result => result.status === "rejected" ? [result.reason.message] : []);
  assert.equal(failures.length, 0, failures.join("\n"));
}
