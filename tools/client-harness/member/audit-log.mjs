import assert from "node:assert/strict";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";

const base = "/v1/communities/" + acceptanceTarget.id;
const epoch = 1_420_070_400_000;
const button = (scope, name) => scope.getByRole("button", {name, exact: true});

// The session that a window uses now.
export function sessionOf(host, via) {
  const token = host.received.findLast(row => row.via === via && row.method === "GET" &&
    row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization;
  assert.ok(token?.startsWith("Bearer "), "The window must have a signed-in session");
  return token;
}

export const api = (host, token, path, method = "GET", body) => host.request("moderation check", base + path, {
  method, headers: {authorization: token, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)
});

export async function openSettings(client, section) {
  await client.pin().click({button: "right"});
  await client.choose("Server Settings");
  const dialog = client.page.getByRole("dialog").filter({hasText: "Server settings"});
  await button(dialog, section).click();
  return dialog;
}

export async function closeSettings({page}) {
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").filter({hasText: "Server settings"}).waitFor({state: "hidden"});
}

// A stored row as the route must show it.
const shown = ({_id, action, actor, target, channel, count, reason, changes, cut}) => ({
  id: _id, action_type: action, user_id: actor ?? null, target_id: target ?? null,
  ...(channel || count) && {options: {...channel && {channel_id: channel}, ...count && {count: String(count)}}}, ...reason && {reason},
  ...changes && {changes: changes.map(({key, id, about, old, new: now}) => ({key, ...id && {target_id: id}, ...about && {about_id: about},
    ...old !== undefined && {old_value: old}, ...now !== undefined && {new_value: now}}))}, ...cut && {cut}
});

// Read every entry in MongoDB, from the route and on the page of this window.
// They must be the same entries in the same order. Answers with both views, oldest first.
export async function compareLog(host, client, via) {
  const rows = await host.auditLog();
  const entries = [];
  for (let next; next !== null;) {
    const response = await api(host, sessionOf(host, via), "/audit-log" + (next ? "?before=" + next : ""));
    assert.equal(response.status, 200, "The window's member must be able to read the audit log");
    const page = await response.json();
    assert.ok(page.entries.length, "Each page of the route must have entries");
    entries.push(...page.entries);
    next = page.next;
  }
  assert.deepEqual(entries, rows.map(shown), "The route must show exactly the stored entries");
  for (const {_id, createdAt} of rows) assert.equal(Number(BigInt(_id) >> 22n) + epoch, createdAt, "An entry's ID must hold its time");
  const dialog = await openSettings(client, "Audit Log");
  const items = dialog.locator("ol.ic-audit > li");
  // The page shows the newest entries and loads earlier ones when asked.
  await client.eventually(async () => {
    const more = button(dialog, "Load More");
    // A real click would scroll first, which loads them too and takes the button away.
    if (await more.count() && await more.getAttribute("aria-disabled") !== "true") await more.evaluate(element => element.click());
    return items.count();
  }, rows.length, "The page must show each stored entry once");
  for (const head of await items.locator("button.ic-audit-head").all()) await head.click();
  const page = await items.evaluateAll(list => list.map(item => ({
    text: item.querySelector(".ic-audit-text > span").textContent, time: Date.parse(item.querySelector("time").dateTime),
    lines: Array.from(item.querySelectorAll(".ic-audit-changes > li"), line => line.textContent)
  })));
  assert.deepEqual(page.map(({time}) => time), rows.map(({createdAt}) => createdAt), "The page must show the entries in their real order");
  await closeSettings(client);
  return {rows: rows.toReversed(), page: page.toReversed()};
}
