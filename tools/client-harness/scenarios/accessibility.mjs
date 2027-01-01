/* global document, window -- evaluated in the page */
import assert from "node:assert/strict";
import axe from "axe-core";
import {inventForum} from "../lib/member.mjs";

export const title = "Axe checks the community, menus, invite, settings and forum";
const forum = inventForum({room: "hardware", threads: 2, replies: 2});
export function extend(methods) {
  const fixture = forum.extend(methods);
  return {
    ...fixture,
    hide() {},
    async community(address) {
      return {...await fixture.community(address), can: {manageCommunity: true}};
    },
    readSettings: () => ({name: "Harness community", description: null, direct: true, revision: 1})
  };
}

// With `within`, only that part of the page, for a window on top of another one. Each of Discord's windows has a header and a main
// part of its own, so the rules that count those on the whole page do not apply there.
const wholePage = ["landmark-no-duplicate-banner", "landmark-no-duplicate-main", "landmark-unique"];
function inspect(page, scope = null, within = null) {
  return page.evaluate(async ([scope, within, wholePage]) => {
    const part = within ? document.querySelector(within) : document;
    if (!part) throw new Error("There is no " + within);
    const {violations} = await window.axe.run(part, {resultTypes: ["violations"], ...within && {rules: Object.fromEntries(wholePage.map(id => [id, {enabled: false}]))}});
    const inside = ([selector]) => {
      if (typeof selector !== "string") return false;
      const element = document.querySelector(selector);
      const owned = '[class*="ic-"]' + (scope ? ", " + scope : "");
      return !!element?.closest(owned);
    };
    return violations.flatMap(({id, nodes}) => nodes.map(({target, html, any, all, none}) => {
      const checks = [...any, ...all, ...none];
      return {
        id, target,
        signature: JSON.stringify([id, target, html, checks.map(check =>
          JSON.stringify([check.id, check.relatedNodes.map(node => [node.target, node.html])])).sort()]),
        owned: inside(target) || checks.some(check => check.relatedNodes.some(node => inside(node.target)))
      };
    }));
  }, [scope, within, wholePage]);
}

export async function audit(client) {
  const {page} = client;
  const slots = '[data-ic-slot="sidebar"], [data-ic-slot="page"]';
  const discord = await client.discordChannel();
  // Inject the locally installed dependency. No browser fetch or external axe service.
  await page.evaluate(axe.source);
  const baseline = new Set((await inspect(page)).filter(node => !node.owned).map(({signature}) => signature));
  const findings = [];
  const nativeCandidates = [];
  const ignored = new Set();
  async function scan(label, scope = slots, within) {
    for (const {id, target, signature, owned: intercord} of await inspect(page, scope, within)) {
      const message = `${label}: axe ${id} at ${target.join(" > ")}`;
      if (intercord) findings.push(message);
      else nativeCandidates.push({id, signature, message});
    }
  }
  async function surface(label, open, scope, close) {
    try {
      await open();
      await scan(label, slots + ", " + scope);
    } catch (error) {
      findings.push(`${label}: ${error.message.split("\n")[0]}`);
    } finally {
      await close?.();
    }
  }

  const menu = (label, target) => surface(label, async () => {
    await target.click({button: "right"});
    await client.menu.waitFor();
  }, '[role="menu"]', async () => {
    if (await client.menu.isVisible()) await client.closeMenu();
  });
  const dialog = page.getByRole("dialog");
  const modal = (label, open) => surface(label, async () => {
    await open();
    await dialog.waitFor();
  }, '[role="dialog"]', async () => {
    if (!await dialog.isVisible()) return;
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
  });
  const settings = label => modal(label, async () => {
    const shortcut = await client.pin().getAttribute("aria-label");
    assert.ok(shortcut, "The community shortcut must have a label");
    await client.pin().click({button: "right"});
    await client.choose("Server Settings");
    await page.getByLabel("Server name").waitFor();
    // Discord can keep the faded tooltip of the shortcut in the page for half a second more. It has no role.
    await page.getByText(shortcut, {exact: true}).waitFor({state: "hidden"});
  });
  const invite = (room, {checkChoices = false} = {}) => modal("invite window", async () => {
    await client.room(room).click({button: "right"});
    await client.choose("Invite to Server");
    if (!checkChoices) return;
    await dialog.waitFor();
    await scan("invite window, closed choices", slots + ', [role="dialog"]');
    for (const name of ["Expire after", "Max number of uses"]) {
      const choice = dialog.locator(`[role="combobox"][aria-label="${name}"]`);
      assert.equal(await choice.getAttribute("aria-expanded"), "false", name + " must report its closed state");
      await choice.press("ArrowDown");
      const list = page.getByRole("listbox");
      try {
        await list.waitFor();
        assert.equal(await choice.getAttribute("aria-expanded"), "true", name + " must report its open state");
        const controls = await choice.getAttribute("aria-controls");
        assert.ok(controls, name + " must identify the popup it controls");
        assert.equal(await list.getAttribute("id"), controls, name + " must control its open list");
      } finally {
        await choice.press("Escape");
        await list.waitFor({state: "hidden"});
      }
    }
  });
  async function finish() {
    // Discord may mount reusable overlay infrastructure on first use.
    await client.leaveThroughDiscord();
    await client.closed(discord, "The axe comparison must return to Discord");
    for (const node of await inspect(page)) if (!node.owned) baseline.add(node.signature);
    for (const {id, signature, message} of nativeCandidates) {
      if (baseline.has(signature)) ignored.add(id);
      else findings.push(message);
    }
    if (ignored.size) console.log("Discord baseline axe matches: " + [...ignored].sort().join(", "));
    assert.ok(!findings.length, findings.join("\n"));
  }
  return {scan, surface, menu, settings, invite, finish};
}

export async function run({client, bridge}) {
  const {page} = client;
  const memberFixture = !!bridge?.calls;
  const {scan, surface, menu, settings, invite, finish} = await audit(client);
  if (memberFixture) await client.signIn();
  else await client.pin().evaluate(pin => pin.click());
  await client.rows.first().waitFor();
  // Audit the idle community after moving off the server shortcut's tooltip.
  await page.locator(".ic-history").hover({position: {x: 5, y: 5}});
  await page.getByRole("tooltip").waitFor({state: "hidden"});
  await scan("open community");
  await menu("channel menu", client.room("nintendo"));
  await menu("message menu", client.lastRow);
  await invite("nintendo");
  if (memberFixture) {
    await settings("community settings");
    await surface("forum", async () => {
      await client.room("hardware").click();
      await page.locator(".ic-forum-thread").first().waitFor();
    }, ".ic-forum-scroller");
  }
  await finish();
}
