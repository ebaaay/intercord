/* global window, document, getComputedStyle -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Name colors follow Discord's setting";
export async function run({client, operators: [operator]}) {
  const {page} = client;
  // The default lab guest role explicitly uses gray. This scenario needs a role with no color.
  await operator.restart({}, {roles: [
    {id: "guest", name: "Guest", position: 1, color: null, hoist: true, permissions: "2048"}
  ]});
  await client.discordChannel();
  await client.open();
  await page.locator(".ic-members bdi").first().waitFor();
  // The names' own color, and whether Discord drew its dot beside them.
  const look = () => page.evaluate(() => {
    const read = (scope, names) => [...document.querySelectorAll(names)].map(name => {
      const text = [...name.querySelectorAll("*"), name].find(element => [...element.childNodes].some(node => node.nodeType === 3 && node.data.trim()));
      return {name: text.textContent.trim(), color: getComputedStyle(text).color, dot: !!name.closest(scope).querySelector("svg circle")};
    });
    const guest = [...document.querySelectorAll(".ic-members bdi")].find(name => name.textContent.trim() === "Lab guest");
    const themeName = guest.cloneNode(false);
    themeName.removeAttribute("style");
    guest.after(themeName);
    const themeColor = getComputedStyle(themeName).color;
    themeName.remove();
    return {
      members: read(".ic-members bdi", ".ic-members bdi"), messages: read("h2, h3", '.ic-message [class^="username_"]'),
      themeColor, guestInlineColor: [guest, ...guest.querySelectorAll("[style]")].some(element => element.style.color)
    };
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
  assert.equal(colored.guestInlineColor, false, "A name without a role color has no inline color");
  assert.equal(plain, colored.themeColor, "A name without a role color matches the theme's computed color");

  for (const style of ["dot", "hidden"]) {
    const {members, messages} = await set(style);
    assert.equal(by(members, "Mina").color, plain, style);
    assert.equal(new Set(messages.map(({color}) => color)).size, 1, "All authors look alike with " + style);
    assert.equal(by(messages, "Mina").dot, style === "dot");
    assert.equal(by(members, "Lab guest").dot, false, "No color, no dot");
  }
}
