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
    async community(address) {
      return {...await fixture.community(address), can: {manageCommunity: true}};
    },
    readSettings: () => ({name: "Harness community", description: null, direct: true, revision: 1})
  };
}

function inspect(page, root) {
  return page.evaluate(async root => {
    const {violations} = await window.axe.run({resultTypes: ["violations"]});
    const inside = ([selector]) => typeof selector === "string" && !!document.querySelector(selector)?.closest(root);
    return violations.flatMap(({id, nodes}) => nodes.map(({target, any, all, none}) => {
      const checks = [...any, ...all, ...none];
      return {
        id, target,
        checks: checks.map(check => JSON.stringify([check.id, check.relatedNodes.map(node => node.target)])).sort(),
        owned: inside(target) || checks.some(check => check.relatedNodes.some(node => inside(node.target)))
      };
    }));
  }, root);
}

export async function run({client, bridge}) {
  const {page} = client;
  const memberFixture = !!bridge.calls;
  const owned = '.ic-community, .ic-rail-item, .ic-window-title, [data-ic-slot="sidebar"]:has(.ic-channel)';
  await client.discordChannel();
  // Inject the locally installed dependency. No browser fetch or external axe service.
  await page.evaluate(axe.source);
  const baseline = new Set((await inspect(page, owned)).filter(node => !node.owned)
    .map(({id, target, checks}) => JSON.stringify([id, target, checks])));
  const findings = [];
  const ignored = new Set();
  async function scan(label, root = owned) {
    for (const {id, target, checks, owned: intercord} of await inspect(page, root)) {
      if (!intercord && baseline.has(JSON.stringify([id, target, checks]))) ignored.add(id);
      else findings.push(`${label}: axe ${id} at ${target.join(" > ")}`);
    }
  }
  async function surface(label, open, scope, close) {
    try {
      await open();
      await scan(label, owned + ", " + scope);
    } catch (error) {
      findings.push(`${label}: ${error.message.split("\n")[0]}`);
    } finally {
      await close?.();
    }
  }

  if (memberFixture) await client.signIn();
  else await client.open();
  await client.rows.first().waitFor();
  await scan("open community");
  const menu = (label, target) => surface(label, async () => {
    await target.click({button: "right"});
    await client.menu.waitFor();
  }, '[role="menu"]', async () => {
    if (await client.menu.isVisible()) await client.closeMenu();
  });
  await menu("channel menu", client.room("nintendo"));
  await menu("message menu", client.lastRow);

  const dialog = page.getByRole("dialog");
  const modal = (label, open) => surface(label, async () => {
    await open();
    await dialog.waitFor();
  }, '[role="dialog"]', async () => {
    if (!await dialog.isVisible()) return;
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
  });
  await modal("invite window", async () => {
    await client.room("nintendo").click({button: "right"});
    await client.choose("Invite to Server");
  });
  if (memberFixture) {
    await modal("community settings", async () => {
      await client.pin().click({button: "right"});
      await client.choose("Server Settings");
      await page.getByLabel("Server name").waitFor();
    });
    await surface("forum", async () => {
      await client.room("hardware").click();
      await page.locator(".ic-forum-thread").first().waitFor();
    }, ".ic-forum-scroller");
  }
  if (ignored.size) console.log("Discord baseline axe matches: " + [...ignored].sort().join(", "));
  assert.ok(!findings.length, findings.join("\n"));
}
