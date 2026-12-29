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
  const {members} = await operator.guild();
  const names = members.map(({user}) => user.global_name);
  // The names' own color, and whether Discord drew its dot beside them.
  const look = () => page.evaluate(names => {
    const read = (scope, selector) => [...document.querySelectorAll(selector)].flatMap(name => {
      // A dot comes with its own role label, before the person's name.
      const text = [...name.querySelectorAll("*"), name].flatMap(element => [...element.childNodes])
        .find(node => node.nodeType === 3 && names.includes(node.data.trim()));
      if (!text) return [];
      return [{name: text.data.trim(), color: getComputedStyle(text.parentElement).color, dot: !!name.closest(scope).querySelector("svg circle")}];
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
  }, names);
  const set = async style => {
    await page.evaluate(roleStyle => window.Vencord.Webpack.Common.FluxDispatcher.dispatch({type: "ACCESSIBILITY_SET_ROLE_STYLE", roleStyle}), style);
    let sample;
    const dot = style === "dot";
    await client.eventually(async () => {
      sample = await look();
      return [sample.members, sample.messages].map(names => names.find(({name}) => name === "Mina")?.dot ?? names.map(({name}) => name));
    }, [dot, dot], `Mina's name in the member list and chat must follow "${style}"`);
    return sample;
  };
  const by = (names, name) => {
    const found = names.find(item => item.name === name);
    assert.ok(found, `Expected ${name} among ${names.map(item => item.name).join(", ")}`);
    return found;
  };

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
