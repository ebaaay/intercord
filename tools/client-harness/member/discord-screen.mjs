// Compare what Vesktop drew with the HTTP API for that same signed-in viewer.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";

const base = "/v1/communities/" + acceptanceTarget.id;
export async function discordScreen(host, client, via = "desktop") {
  const authorization = host.received.findLast(row => row.via === via && row.method === "GET" &&
    row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization;
  assert.ok(authorization, "The screen must have read the directory with a member session");
  // All members share one guild snapshot at a time. Whoever comes too early hears when to come back.
  const read = async (path, tries = 5) => {
    const response = await host.request("Discord screen assertion", path, {headers: {authorization}});
    const body = await response.json();
    if (response.status === 429 && tries > 1) {
      await delay(Math.min(body.retry_after, 10) * 1000);
      return read(path, tries - 1);
    }
    assert.equal(response.status, 200, `${path} answered ${response.status}`);
    return body;
  };
  const {memberDiscordApi} = await read(base);
  assert.equal(memberDiscordApi.version, 1);
  const guild = await read("/api/v10/guilds/" + memberDiscordApi.guildId);
  const page = client.page;
  const compare = (drawn, expected, label) => client.eventually(drawn, expected, label)
    .catch(error => { throw new Error(error.message.replaceAll("\n", " ")); });
  return {
    async sidebar(plant = false) {
      const channels = guild.channels.toSorted((a, b) => a.position - b.position);
      const rooms = parent => channels.filter(row => row.parent_id === parent && row.type !== 4)
        .map(row => ["ic-channel-" + row.intercord_id, row.name]);
      const expected = [...rooms(null), ...channels.filter(row => row.type === 4)
        .flatMap(row => [["category", row.name], ...rooms(row.id)])];
      const rows = page.locator("nav").filter({has: page.locator(".ic-guild-header")})
        .locator('.ic-channel:visible, [data-list-item-id^="intercord-channels___"]:not([data-list-item-id*="___ic-channel-"]):visible');
      const drawn = () => rows.evaluateAll(items => items.flatMap(item => {
        const name = item.innerText.trim();
        if (item.matches(".ic-channel")) {
          const selector = '[id^="ic-channel-"], [data-list-item-id*="___ic-channel-"]';
          const row = item.closest(selector) ?? item.querySelector(selector);
          const id = row?.id.startsWith("ic-channel-") ? row.id : row?.getAttribute("data-list-item-id")?.split("___").at(-1);
          return [[id, name]];
        }
        return name && name !== "Text channels" && !item.querySelector(".ic-channel") ? [["category", name]] : [];
      }));
      await compare(drawn, expected, "The visible sidebar must match the v10 snapshot");
      if (plant) {
        assert.ok(expected.length > 1);
        const observed = await drawn();
        assert.throws(() => assert.deepEqual(observed, expected.toReversed(), "Sidebar comparison"), /Sidebar comparison/);
        console.log("Discord screen rejected a planted sidebar order");
      }
    },
    async history(localId, plant = false) {
      const channel = guild.channels.find(row => row.intercord_id === localId);
      assert.ok(channel, "The opened channel must exist in the v10 snapshot");
      const history = await read("/api/v10/channels/" + channel.id + "/messages");
      const log = page.getByRole("log", {name: "Messages in " + channel.name, exact: true});
      await log.waitFor();
      const rows = log.locator(".ic-rows > li:has(.ic-message):visible");
      const drawn = () => rows.evaluateAll(items => items.map(item => {
        const content = item.querySelector('[id^="message-content-"]:not(.ic-quote *)');
        if (!content) return [item.id, null, false];
        // Discord puts the edit marker and its timestamp tooltip in the markup.
        const marker = [...content.querySelectorAll("*")].find(node => node.textContent.trim() === "(edited)");
        if (!marker) return [item.id, content.innerText.trim(), false];
        const body = content.ownerDocument.createRange();
        body.selectNodeContents(content);
        body.setEndBefore(marker);
        return [item.id, body.toString().trim(), true];
      }));
      const expected = history.toReversed().map(row => ["ic-post-" + row.intercord_id, row.content, row.edited_timestamp !== null]);
      await compare(drawn, expected, "The open conversation must match v10 in chronological order");
      if (plant) {
        const wrong = structuredClone(expected);
        wrong[0][1] += " (planted)";
        const observed = await drawn();
        assert.throws(() => assert.deepEqual(observed, wrong, "History comparison"), /History comparison/);
        console.log("Discord screen rejected planted message content");
      }
    },
    async roster(drawn, plant = false) {
      const roles = new Map(guild.roles.map(role => [role.id, role]));
      const groups = new Map();
      for (const {user, roles: assigned} of guild.members) {
        const ranked = assigned.map(id => roles.get(id)).sort((a, b) => b.position - a.position);
        const hoisted = ranked.find(role => role.hoist);
        const color = ranked.find(role => role.color !== 0)?.color ?? 0;
        const rgb = color ? `rgb(${color >> 16}, ${(color >> 8) & 255}, ${color & 255})` : "";
        const key = hoisted?.id ?? guild.id;
        if (!groups.has(key)) groups.set(key, {title: hoisted?.name ?? "Members", position: hoisted?.position ?? -1, people: []});
        const label = user.username === user.intercord_id ? "Member " + user.intercord_id.slice(2, 10) : user.username;
        const name = user.global_name ?? label;
        groups.get(key).people.push([name, rgb]);
      }
      const collator = new Intl.Collator(undefined, {sensitivity: "base", numeric: true});
      const expected = [...groups.values()].sort((a, b) => b.position - a.position).flatMap(({title, people}) =>
        [[title + " — " + people.length, ""], ...people.sort((a, b) => collator.compare(a[0], b[0]))]);
      await compare(drawn, expected, "Hoisted groups and name colors must match the v10 roles and members");
      if (plant) {
        const wrong = structuredClone(expected);
        wrong[1][1] = "rgb(1, 2, 3)";
        const observed = await drawn();
        assert.throws(() => assert.deepEqual(observed, wrong, "Roster comparison"), /Roster comparison/);
        console.log("Discord screen rejected a planted roster color");
      }
    }
  };
}
