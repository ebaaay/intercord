/* global document, getComputedStyle, NodeFilter, window -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {join} from "node:path";
import {results} from "../lib/config.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "A signed-in member searches and jumps to a loaded result";

// The contrast of each text in the panel with the panel's background, as WCAG counts it.
const contrasts = panel => panel.evaluate(section => {
  const context = Object.assign(document.createElement("canvas"), {width: 1, height: 1}).getContext("2d", {willReadFrequently: true});
  const light = color => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue] = [...context.getImageData(0, 0, 1, 1).data].map(part => part / 255).map(part => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4);
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const ground = light(getComputedStyle(section.closest(".ic-search-results")).backgroundColor), found = [];
  for (const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT); walker.nextNode();) {
    const {parentElement: element, data} = walker.currentNode, ink = light(getComputedStyle(element).color);
    if (data.trim() && !element.closest("button")) found.push([data.trim(), (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05)]);
  }
  return {ground, texts: found};
});

export async function run({operators: [host], ...first}) {
  await host.post(host.second, "Searchable orchard fixture");
  await signIn({...first, operator: host, actor: "alice"});
  const {client} = first;
  await client.openRoom("arcade-fixture");
  await client.row("Searchable orchard fixture").waitFor();
  const field = client.page.locator(".ic-search input");
  await field.fill("orchard in:arcade-fixture");
  await field.press("Enter");
  const result = client.page.getByRole("region", {name: "Search Results"});
  await result.getByText("Searchable orchard fixture").waitFor();
  // Discord's own switch for this device. The settings of the account stay.
  const dispatch = action => client.page.evaluate(action => window.Vencord.Webpack.Common.FluxDispatcher.dispatch(action), action);
  for (const theme of ["dark", "light"]) {
    await dispatch({type: "SET_THEME_OVERRIDE", theme});
    await client.eventually(async () => (await contrasts(result)).ground > 0.5, theme === "light", `The panel must take the background of the ${theme} theme`);
    await client.page.screenshot({path: join(results, `member-search-${theme}.png`), animations: "disabled"});
    const {texts} = await contrasts(result);
    assert.ok(texts.length >= 6, "The panel must have its heading, query, count, author, time and text");
    assert.deepEqual(texts.filter(([, contrast]) => contrast < 4.5), [], `Every text in the search results must be readable in the ${theme} theme`);
  }
  await dispatch({type: "CLEAR_THEME_OVERRIDE"});
  await result.getByRole("button", {name: "Jump", exact: true}).click();
  await result.getByRole("button", {name: "Close", exact: true}).press("Escape");
  await result.waitFor({state: "hidden"});
  await client.eventually(() => field.evaluate(node => node === node.ownerDocument.activeElement), true, "Escape returns focus to Search");
}
