/* global window, document, getComputedStyle -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Name colors follow Discord's setting";
export async function run({client}) {
  const {page} = client;
  await client.discordChannel();
  await client.open();
  await page.locator(".ic-members bdi").first().waitFor();
  // The names' own color, and whether Discord drew its dot beside them.
  const look = () => page.evaluate(() => {
    const read = (scope, names) => [...document.querySelectorAll(names)].map(name => {
      const text = [...name.querySelectorAll("*"), name].find(element => [...element.childNodes].some(node => node.nodeType === 3 && node.data.trim()));
      return {name: text.textContent.trim(), color: getComputedStyle(text).color, dot: !!name.closest(scope).querySelector("svg circle")};
    });
    return {members: read(".ic-members bdi", ".ic-members bdi"), messages: read("h2, h3", '.ic-message [class^="username_"]')};
  });
  const set = async style => {
    await page.evaluate(roleStyle => window.Vencord.Webpack.Common.FluxDispatcher.dispatch({type: "ACCESSIBILITY_SET_ROLE_STYLE", roleStyle}), style);
    await client.eventually(async () => (await look()).members.some(({dot}) => dot), style === "dot", `The member list must follow "${style}"`);
    return look();
  };
  const by = (names, name) => names.find(item => item.name === name);

  const colored = await set("username");
  const plain = by(colored.members, "Lab guest").color;
  assert.equal(by(colored.members, "Mina").color, "rgb(246, 177, 94)");
  assert.equal(by(colored.messages, "Mina").color, "rgb(246, 177, 94)");
  assert.notEqual(plain, "rgb(192, 197, 206)", "A name without a role color takes the theme's");

  for (const style of ["dot", "hidden"]) {
    const {members, messages} = await set(style);
    assert.equal(by(members, "Mina").color, plain, style);
    assert.equal(new Set(messages.map(({color}) => color)).size, 1, "All authors look alike with " + style);
    assert.equal(by(messages, "Mina").dot, style === "dot");
    assert.equal(by(members, "Lab guest").dot, false, "No color, no dot");
  }
}
