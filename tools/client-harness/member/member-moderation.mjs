import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {compareLog} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {approveSignIn, joinIfOffered, signIn} from "./sign-in.mjs";

export const title = "Signed-in moderation in Vesktop as owner and affected member";
export const limit = 240_000;
export const operator = (name, options) => startMemberOperator(name, {
  ...options, extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]
});

const base = "/v1/communities/" + acceptanceTarget.id;
const actions = {
  timeout: ["/moderation/timeouts", "timeout_applied", "Time out", "Time out"],
  endTimeout: ["/moderation/timeout-removals", "timeout_removed", "Remove timeout from", "Remove timeout"],
  kick: ["/moderation/kicks", "member_kicked", "Kick", "Kick"],
  ban: ["/bans", "member_banned", "Ban", "Ban"],
  unban: ["/bans/removals", "member_unbanned", "Remove ban of", "Remove ban"]
};
const menuLabels = {timeout: /^(Time out|Timeout|Change timeout of) /i, endTimeout: /^Remove timeout/i, kick: /^Kick /i, ban: /^Ban /i};
const general = "/channels/general/messages";
const memberName = id => "Member " + id.slice(2, 10);
const minimum = 1;
const uiSeconds = 60;

export async function run({operators: [host], openSecond, ...desktop}) {
  const {owner} = host;
  const direct = (authorization, suffix, method = "GET", body) => host.request("moderation probe", base + suffix, {
    method, headers: {authorization, "content-type": "application/json"}, body: body && JSON.stringify(body)
  });
  const status = async (response, wanted, label) => {
    await response.body?.cancel();
    assert.ok(response.status === wanted, label);
  };
  const request = (via, suffix, after = 0, method = "GET") => host.received.slice(after).findLast(row =>
    row.via === via && row.method === method && row.path.split("?")[0] === base + suffix && row.status === 200);
  const bearer = (via, after = 0) => host.received.slice(after).findLast(row =>
    row.via === via && row.method === "GET" && row.path.split("?")[0] === base + "/directory" &&
    [200, 304].includes(row.status))?.headers.authorization;
  async function fixtureBearer(actor) {
    const start = host.received.length;
    await actor.directory();
    const auth = bearer("fixture owner", start);
    assert.ok(auth, "The fixture must read the host with a member session");
    return auth;
  }
  const generation = async target => {
    const member = (await owner.directory()).members.find(row => row.id === target);
    assert.ok(Number.isSafeInteger(member?.generation), "An active target must have a generation");
    return member.generation;
  };
  async function bodyFor(kind, target, reason, seconds) {
    const body = {target, request_id: randomUUID(), reason};
    if (kind !== "ban" && kind !== "unban") body.target_generation = await generation(target);
    if (kind === "timeout") body.duration_seconds = seconds;
    return body;
  }
  async function auditDelta(before, count, label) {
    const previous = new Set(before.map(row => JSON.stringify(row)));
    const added = (await host.moderationAudit()).filter(row => !previous.delete(JSON.stringify(row)));
    assert.ok(previous.size === 0 && added.length === count, label);
    return added;
  }
  async function auditAction(before, kind, {target, reason, request_id, duration_seconds}, start, generation) {
    const end = Date.now();
    const departure = kind === "kick" ? "kicked" : kind === "ban" ? "banned" : undefined;
    const rows = await auditDelta(before, departure ? 2 : 1, "A moderation action must add only its expected audit records");
    const row = rows.find(row => row.request === request_id);
    assert.ok(row, "Every successful moderation request must have its own receipt");
    assert.deepEqual([row.event, row.actor, row.target, row.reason, row.seconds],
      [actions[kind][1], owner.memberId, target, reason, duration_seconds ?? null],
      "The audit record must match the request, action, actor, target, reason and timeout duration");
    if (departure) {
      const other = rows.find(other => other !== row);
      assert.deepEqual([other.event, other.request, other.id],
        [departure, null, {member: {origin: acceptanceTarget.origin, community: acceptanceTarget.id, member: target}, generation: generation + 1}],
        "The departure record must identify the membership ended by the moderation action");
    }
    if (duration_seconds) {
      const applied = row.until - duration_seconds * 1000;
      assert.ok(applied >= start && applied <= end, "The timeout receipt must imply when it was applied");
    }
  }
  const send = async (auth, responseStatus, label) => status(await direct(auth, general, "POST",
    {content: "Fixture direct post " + label, nonce: randomUUID()}), responseStatus, label);
  async function removed(auth, code) {
    const response = await direct(auth, "/directory");
    const body = await response.json();
    assert.ok(response.status === 401 && body.code === code, "The previous session must be refused with the removal outcome");
    assert.deepEqual(Object.keys(body).sort(), ["code", "error"], "The removed member gets only the outcome");
  }
  const see = (locator, label, timeout) => locator.waitFor({timeout}).catch(() => { throw new Error(label); });
  const click = (locator, label) => locator.click().catch(() => { throw new Error(label); });
  const button = (page, name) => page.getByRole("button", {name, exact: true});
  async function openMenu(client, target) {
    const member = client.page.locator(`[data-ic-member="${target}"]`);
    const show = button(client.page, "Show Member List");
    if (!await member.isVisible() && await show.isVisible()) await show.click();
    await member.click({button: "right"}).catch(() => { throw new Error("The target must be in the member list"); });
    await see(client.menu, "The member menu must open");
  }
  const menuAction = (client, kind) => client.menu.getByRole("menuitem", {name: menuLabels[kind]})
    .or(client.menu.locator(`[role="menuitem"][id$="ic-${kind}"]`));
  async function uiAction(kind, target, reason) {
    const {client, bridge} = desktop, {page} = client;
    const name = memberName(target), [suffix, , heading, confirm] = actions[kind];
    if (kind !== "unban") {
      await openMenu(client, target);
      await click(menuAction(client, kind), kind + " must be offered to the owner");
    }
    const dialog = page.getByRole("alertdialog", {name: heading + " " + name});
    await dialog.getByRole("textbox", {name: "Reason (optional)"}).fill(reason);
    if (kind === "timeout") await dialog.getByRole("radio", {name: "60 seconds"}).check();
    const banGeneration = kind === "ban" ? await generation(target) : undefined;
    const before = await host.moderationAudit();
    const count = host.received.length, start = Date.now();
    await click(button(dialog, confirm), "The owner must be able to confirm " + kind);
    await dialog.waitFor({state: "hidden"}).catch(() => { throw new Error("The host must confirm " + kind); });
    const mutation = request(bridge.via, suffix, count, "POST");
    assert.ok(mutation, "The confirmed action must succeed at the host");
    const body = JSON.parse(mutation.body);
    assert.deepEqual([body.target, body.reason], [target, reason], "The action must send the intended target and reason");
    if (kind === "timeout") assert.equal(body.duration_seconds, uiSeconds, "The UI must send the selected duration");
    await auditAction(before, kind, body, start, banGeneration ?? body.target_generation);
  }
  async function fixtureAction(kind, target, reason, seconds) {
    const body = await bodyFor(kind, target, reason, seconds);
    const priorGeneration = kind === "ban" ? await generation(target) : body.target_generation;
    const before = await host.moderationAudit(), start = Date.now();
    const response = await direct(ownerAuth, actions[kind][0], "POST", body);
    assert.ok(response.status === 200, "The fixture owner must be able to " + kind);
    const result = await response.json();
    await auditAction(before, kind, body, start, priorGeneration);
    return result;
  }

  let member = await host.openMember();
  const target = member.memberId;
  const readable = "Fixture message retained through moderation";
  await host.messages("general", member).post(readable);
  await signIn({...desktop, operator: host, actor: "alice"});
  const ownerAuth = await fixtureBearer(owner);
  let memberAuth = await fixtureBearer(member);
  await uiAction("timeout", target, "Fixture owner timeout");
  await send(memberAuth, 403, "The host must refuse a post during the owner's timeout");
  assert.ok((await host.messages("general", member).history()).some(row => row.content === readable), "A timed-out member must still read");
  assert.ok((await owner.timeouts())?.timeouts.some(row => row.member === target), "The host must list the running timeout for the owner");
  await uiAction("endTimeout", target, "Fixture owner restores posting");
  await send(memberAuth, 200, "The owner can restore posting early");
  await uiAction("kick", target, "Fixture owner kick");
  await removed(memberAuth, "kicked");
  member = await host.openMember();
  assert.equal(member.memberId, target, "The kicked fixture member must rejoin");
  memberAuth = await fixtureBearer(member);
  const ownerReason = "Fixture owner ban reason";
  await uiAction("ban", target, ownerReason);
  await removed(memberAuth, "banned");
  await desktop.client.pin().click({button: "right"});
  await desktop.client.choose("Server Settings");
  const settings = desktop.client.page.getByRole("dialog").filter({hasText: "Server settings"});
  await click(button(settings, "Bans"), "The owner must be able to open the ban list");
  const listed = settings.getByRole("listitem").filter({hasText: ownerReason});
  await see(listed.getByText(memberName(target), {exact: true}), "The ban list must identify the banned member and reason");
  await click(button(listed, "Remove ban of " + memberName(target)), "The ban list must offer removal");
  await uiAction("unban", target, "Fixture owner lifts ban");
  await listed.waitFor({state: "hidden"});
  await desktop.client.page.keyboard.press("Escape");

  const screen = await openSecond(), {client, session, bridge} = screen, {page} = client;
  const signInArgs = {client, session, operator: host, actor: "bob"};
  await signIn(signInArgs);
  const auth = () => bearer(bridge.via);
  assert.ok(auth(), "The affected member must sign in through Vesktop");
  const peer = await host.openMember("charlie");
  const initialRoles = await (await direct(ownerAuth, "/roles")).json();
  const common = initialRoles.roles.find(role => role.id === "everyone");
  const role = (id, name, position, permissions) => ({id, name, position, permissions, hoist: true, color: null});
  const plain = role("fixture-plain", "Fixture regular", 1, "0");
  const mod = role("fixture-mod", "Fixture moderator", 2, String(2 ** 40 + 6));
  const senior = role("fixture-senior", "Fixture senior", 3, "0");
  const kicker = role("fixture-kicker", "Fixture kicker", 4, "2");
  async function setRanks(held, peerRole) {
    const {revision} = await (await direct(ownerAuth, "/roles")).json();
    const assignments = await Promise.all([[target, held], [peer.memberId, peerRole]].filter(([, role]) => role)
      .map(async ([member, role]) => ({member, generation: await generation(member), roleIds: [role.id]})));
    const after = host.received.length;
    await status(await direct(ownerAuth, "/roles", "PUT", {
      revision, roles: [common, plain, mod, senior, kicker], channels: initialRoles.channels, assignments
    }), 200, "The fixture must set the ranks through the host");
    await client.eventually(() => !!bearer(bridge.via, after), true, "Vesktop must refresh after a rank change");
    for (const named of new Set([held, peerRole].filter(Boolean))) {
      await see(page.locator(".ic-members").getByText(named.name).first(), "Vesktop must show the new member rank");
    }
  }
  async function denied(target, label) {
    await openMenu(client, target);
    for (const kind of ["timeout", "endTimeout", "kick", "ban"]) {
      assert.equal(await menuAction(client, kind).count(), 0, label + " must have no " + kind + " menu action");
    }
    await client.closeMenu();
    const before = await host.moderationAudit();
    for (const kind of ["timeout", "endTimeout", "kick", "ban"]) {
      const body = await bodyFor(kind, target, "Fixture refused moderation", uiSeconds);
      await status(await direct(auth(), actions[kind][0], "POST", body), 403, label + " must be refused at the host");
    }
    await auditDelta(before, 0, "Refused moderation requests must leave the audit records unchanged");
  }
  await setRanks(plain);
  await denied(peer.memberId, "An ordinary member acting on a lower-ranked member");
  await status(await direct(auth(), "/bans"), 403, "An ordinary member must be refused the ban list");
  await setRanks(mod);
  await openMenu(client, peer.memberId);
  for (const kind of ["timeout", "kick", "ban"]) await see(menuAction(client, kind), "A moderator must be offered " + kind + " for a lower rank");
  await client.closeMenu();
  await denied(owner.memberId, "A moderator acting on the owner");
  await setRanks(mod, mod);
  await denied(peer.memberId, "A moderator acting on an equal rank");
  await setRanks(mod, senior);
  await denied(peer.memberId, "A moderator acting on a higher rank");
  await setRanks(kicker);
  for (const kind of ["timeout", "endTimeout", "ban"]) {
    const body = await bodyFor(kind, peer.memberId, "Fixture refused moderation", uiSeconds);
    await status(await direct(auth(), actions[kind][0], "POST", body), 403, "The right to kick must not include " + kind);
  }
  await setRanks();
  await fixtureAction("ban", peer.memberId, "Fixture ban that only a moderator may lift");
  await status(await direct(auth(), actions.unban[0], "POST", await bodyFor("unban", peer.memberId, "Fixture refused moderation")), 403,
    "An ordinary member must not lift a ban");
  await fixtureAction("unban", peer.memberId, "Fixture ban lifted by the owner");

  const {until: shortEnd} = await fixtureAction("timeout", target, "Fixture minimum host timeout", minimum);
  await client.eventually(() => Date.now() >= shortEnd, true, "The one-second host timeout must reach its deadline", 3000);
  await send(auth(), 200, "Posting must return after the host minimum timeout");
  const notice = page.getByRole("status").filter({hasText: "You are timed out until"});
  const socket = () => host.desktopSockets(bridge.via).find(wire => wire.readyState === wire.OPEN);
  const live = after => host.events.slice(after).some(event => event.via === bridge.via && event.op === "ready");
  const ready = (after, old) => client.eventually(() => !!socket() && socket() !== old && live(after), true, "The affected member needs a live socket");
  const own = await (await direct(auth(), general, "POST", {content: "Fixture message to edit", nonce: randomUUID()})).json();
  const edit = async (wanted, label) => status(await direct(auth(), general + "/" + own.id, "PATCH",
    {content: "Fixture edited message " + label, nonce: randomUUID()}), wanted, label);
  await edit(200, "A member may edit before the timeout");
  const checkTimeout = async (until, label) => {
    await see(notice, label + " must show a timeout notice");
    // The date of an earlier timeout can stay until the app has read the directory again, one to two seconds after the change.
    await client.eventually(async () => Date.parse(await notice.locator("time").getAttribute("datetime")), until,
      label + " must show the host deadline", 5000);
    assert.equal(await client.composer.count(), 0, label + " must hide the composer");
    await send(auth(), 403, label + " must refuse a direct post");
    await edit(403, label + " must refuse an edit");
    await see(client.row(readable), label + " must leave existing messages readable");
  };
  await ready(0);
  const appliedAt = Date.now();
  const {until} = await fixtureAction("timeout", target, "Fixture timeout to expire in Vesktop", uiSeconds);
  const beforeExpiry = await host.moderationAudit();
  await checkTimeout(until, "A running timeout");
  const during = "Fixture live post during timeout";
  await host.post("general", during);
  await see(client.row(during), "A timed-out member must receive new posts");
  const old = socket(), from = host.events.length, requests = host.received.length;
  old.terminate();
  await ready(from, old);
  await client.eventually(() => !!bearer(bridge.via, requests), true, "Reconnect must reread the directory");
  await checkTimeout(until, "A timeout after reconnect");
  await see(client.composer, "The composer must return after 60 measured seconds", Math.max(1, until - Date.now()) + 10_000);
  assert.ok(Date.now() >= until, "The composer must not return before the host deadline");
  await auditDelta(beforeExpiry, 0, "Natural timeout expiry must leave the audit records unchanged");
  console.log(`member-moderation: composer restored after ${((Date.now() - appliedAt) / 1000).toFixed(1)} seconds`);
  await send(auth(), 200, "The host must allow posting after expiry");
  const {until: manualEnd} = await fixtureAction("timeout", target, "Fixture timeout to lift early", uiSeconds);
  await checkTimeout(manualEnd, "A second timeout");
  await fixtureAction("endTimeout", target, "Fixture timeout lifted early");
  await see(client.composer, "Lifting a timeout must restore the composer");
  assert.ok(Date.now() < manualEnd, "The timeout must end before its deadline");
  await send(auth(), 200, "The host must allow posting after removal");

  await page.clock.install();
  async function remove(kind, code, notice) {
    const oldAuth = auth();
    const {channels, members} = await owner.directory();
    const messages = await host.messages("general").history();
    const communityData = [...channels.filter(channel => channel.id !== "general").flatMap(({id, name}) => [id, name]),
      ...members.flatMap(({id, name}) => [id, name]), ...messages.map(({content}) => content)];
    await ready(0);
    // The live connection must take the member out while renderer polls are paused.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    try {
      await fixtureAction(kind, target, "Fixture member pass " + kind);
      await see(notice, "The affected member must see the " + code + " outcome live");
      const gone = await memberPageState(page, {absent: communityData, extra: ["[aria-label*='#general']"]});
      assert.ok(!gone.hasData && !await page.getByText(/\bgeneral\b/i).count(),
        "Member removal must clear community messages, channels and names from the page");
      assert.equal(gone.controls,
        0, "Member removal must clear the transcript, composer and community controls");
      assert.deepEqual(await page.locator(".ic-membership").getByRole("button").allTextContents(), ["Check again", "Close"],
        "The removal notice must offer only Check again and Close");
      await removed(oldAuth, code);
    } finally {
      await page.clock.resume();
    }
  }
  const retry = async () => {
    await button(page, "Check again").click();
    await approveSignIn(signInArgs);
  };
  async function rejoin(label) {
    assert.ok(!(await owner.directory()).members.some(row => row.id === target), "The member must have left before rejoining");
    const start = host.events.length, before = host.received.length;
    await retry();
    await joinIfOffered(client, "bob");
    await ready(start);
    assert.ok(request(bridge.via, "/membership/join", before, "POST"), "Vesktop must submit a new join to the host");
    await see(client.row(readable), label);
  }
  await status(await direct(auth(), "/audit-log"), 403, "An ordinary member must be refused the audit log");
  await desktop.client.pin().click({button: "right"});
  await desktop.client.choose("Server Settings");
  await click(button(settings, "Audit Log"), "The owner must be able to open the audit log");
  const kicks = settings.getByRole("list", {name: "Audit Log"}).getByRole("listitem").filter({hasText: "kicked " + memberName(target)});
  await see(kicks.first(), "The audit log must show the earlier kick");
  const earlier = await kicks.count();
  await remove("kick", "kicked", page.getByText("You were kicked from this server", {exact: true}));
  await desktop.client.eventually(() => kicks.count(), earlier + 1, "A kick must appear in the open audit log");
  await click(kicks.first().getByRole("button"), "The new entry must unfold");
  await see(kicks.first().getByText("Fixture member pass kick", {exact: false}), "The unfolded entry must show the reason");
  await desktop.client.page.keyboard.press("Escape");
  await rejoin("The kicked member must regain access after joining");
  const banned = page.getByText("You are banned from this server", {exact: true});
  await remove("ban", "banned", banned);
  const bannedSignIn = host.received.length;
  await retry();
  await see(banned, "A new sign-in must be refused while the ban holds");
  assert.ok(host.received.slice(bannedSignIn).some(row => row.via === bridge.via && row.method === "POST" &&
    row.path === base + "/membership/resume" && row.status === 403), "The host must refuse the new sign-in");
  assert.equal(await button(page, "Join community").count(), 0, "A banned account must have no join action");
  await fixtureAction("unban", target, "Fixture member pass unban");
  await rejoin("The unbanned member must regain access after joining");

  // The log has each accepted action of this whole run once and in order, and nothing for a refused one.
  const numbers = {timeout: 24, endTimeout: 24, kick: 20, ban: 22, unban: 23};
  const accepted = host.received.flatMap(row => {
    const kind = row.method === "POST" && row.status === 200 && Object.keys(actions).find(name => row.path === base + actions[name][0]);
    if (!kind) return [];
    const {target, reason} = JSON.parse(row.body);
    return [[numbers[kind], owner.memberId, target, reason]];
  });
  const {rows, page: entries} = await compareLog(host, desktop.client, desktop.bridge.via);
  const kept = rows.map((row, index) => [row, entries[index]]).filter(([row]) => row.action >= 20 && row.action <= 24);
  assert.equal(accepted.length, 14, "This run must have made fourteen moderation actions");
  assert.deepEqual(kept.map(([row]) => [row.action, row.actor, row.target, row.reason]), accepted, "The audit log must have exactly the accepted actions");
  const ownerName = (await owner.directory()).members.find(({id}) => id === owner.memberId).name;
  for (const [row, entry] of kept) {
    assert.ok(entry.text.startsWith(ownerName + " ") && entry.text.includes(memberName(row.target)) &&
      entry.lines.includes("With reason " + row.reason), `The page must say who did it, to whom and why, not ${entry.text}: ${entry.lines.join(" / ")}`);
  }
}
