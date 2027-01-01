/* global document, MutationObserver, window -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {cameraPhoto, chunks, filename, traces} from "./camera-photo.mjs";
import {colorOf, colors, photo} from "./member-icon.mjs";
import {neighbour, startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {approveSignIn, joinIfOffered} from "./sign-in.mjs";

export const title = "Settings, picture, ownership transfer, restore and isolation of two communities in signed-in Vesktop profiles";
export const limit = 360_000;
export const operator = (host, options) => startMemberOperator(host, {...options, twoCommunities: true, pictures: true,
  extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const button = (scope, name) => scope.getByRole("button", {name, exact: true});
const base = [acceptanceTarget.id, neighbour.communityId].map(id => "/v1/communities/" + id);
const general = "/channels/general/messages";
const brand = {name: "Fixture Lantern Arcade", description: "Fixture lanterns and high scores", direct: false};
const staff = '[role="menuitem"]:is([id$="intercord-transfer"], [id$="ic-timeout"], [id$="ic-endTimeout"], [id$="ic-kick"], [id$="ic-ban"])';
const denied = {error: "Forbidden"};
const transferTitle = "Transfer Ownership";
const ownerControls = /^(?:server settings|overview|channels|bans|transfer ownership|confirm transfer|save changes|upload image|remove server icon|permissions|use the category’s permissions|hide it anyway|(?:create|edit|delete) (?:channel|category|role)(?: .*)?|(?:timeout|change timeout of|remove timeout from|kick|ban|unban) .+)$/i;

async function confirm({page}, control) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  try {
    await page.clock.runFor(600);
    await control.click();
  } finally {
    await page.clock.resume();
  }
}

function screen(desktop, host, actor) {
  const {client, bridge: {via}} = desktop, {page} = client;
  const reads = (row, index = 0) => row.via === via && row.method === "GET" &&
    ["", "/directory", "/ownership"].some(path => row.path.split("?")[0] === base[index] + path);
  const auth = (index = 0) => {
    const value = [host, ...host.peers][index].received.findLast(row =>
      reads(row, index) && row.status === 200 && row.headers.authorization)?.headers.authorization;
    assert.ok(value?.startsWith("Bearer "), "The Vesktop profile must have a signed-in session");
    return value;
  };
  const dialog = page.getByRole("dialog").filter({hasText: "Server settings"});
  // Playwright catches the file picker only while someone listens, and a click can overtake the switch.
  page.on("filechooser", () => {});
  const options = index => ({...desktop, operator: host, actor, index});
  const socket = () => host.desktopSockets(via).find(wire => wire.readyState === wire.OPEN);
  const notice = (at, op) => host.events.slice(at).find(row =>
    row.via === via && row.op === op && (op !== "event" || row.kind === "update"));
  const wait = (read, label) => client.eventually(read, true, label);
  const openMenu = async (target, index = 0) => {
    const row = target ? page.locator(`[data-ic-member="${target}"]`) : client.pin(index);
    const show = button(page, "Show Member List");
    if (target && !await row.isVisible() && await show.isVisible()) await show.click();
    await row.click({button: "right"});
    await client.menu.waitFor();
  };
  return {client, page, auth, via, reads, wait, dialog, options, socket, notice, openMenu,
    async settings(index = 0) {
      await openMenu(null, index);
      await client.choose("Server Settings");
      await dialog.getByRole("heading", {name: "Overview", exact: true}).waitFor();
      return dialog;
    },
    async pick(file) {
      const chooser = page.waitForEvent("filechooser");
      await button(dialog, "Upload Image").click();
      await (await chooser).setFiles(file);
      await dialog.getByLabel("Preview of the new server icon", {exact: true}).locator("img").waitFor();
    },
    // Both pictures must be exactly the bytes that the hosts serve.
    async branding({name, description}, pictures) {
      await page.locator(".ic-guild-header").filter({hasText: name}).and(page.getByLabel(description, {exact: true})).waitFor();
      await client.eventually(() => page.locator(".ic-rail-icon").evaluateAll(pins => pins.map(pin =>
        [pin.getAttribute("aria-label"), pin.querySelector("img.ic-community-picture")?.naturalWidth > 0 &&
          pin.querySelector("img.ic-community-picture").getAttribute("src")])), [
        [name + " · Intercord · " + acceptanceTarget.address, pictures[0].src], [neighbour.name + " · Intercord · " + host.peers[0].address, pictures[1].src]
      ], actor + " must see both server labels and the current picture of each");
    }
  };
}

export async function run({operators: [host, garden], openSecond, ...primary}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-ownership\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Ownership scenario, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n")[0]}`, {cause: error});
  }

  async function verify() {
    const alice = screen(primary, host, "alice"), bob = screen(await openSecond(), host, "bob");
    const users = [alice, bob];
    async function request(token, path, method = "GET", body, status = 200, index = 0) {
      const response = await [host, garden][index].request("ownership assertion", base[index] + path, {
        method, headers: {authorization: token, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)
      });
      const raw = await response.text();
      assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
      return JSON.parse(raw);
    }
    const ownership = (token, index = 0) => request(token, "/ownership", "GET", undefined, 200, index);
    const consent = (token, revision, index = 0) => request(token, "/ownership/consent", "POST", {revision}, 200, index);
    const transfer = (token, {member: target, generation: target_generation}, revision, status = 200) =>
      request(token, "/ownership/transfer", "POST", {target, target_generation, revision, request_id: randomUUID()}, status);
    const move = async (owner, target, revision) => assert.deepEqual(await transfer(owner, target, revision),
      {member_id: target.member, revision: revision + 1, retry: false});
    const close = async (view, dialog = view.dialog) => {
      await view.page.keyboard.press("Escape");
      await dialog.waitFor({state: "hidden"});
    };
    // The picture that a stranger reads from the host, without a session.
    async function picture(index) {
      const read = async path => {
        const response = await [host, garden][index].request("picture assertion", base[index] + path);
        assert.equal(response.status, 200, "Anyone may read the picture");
        return response;
      };
      const {communityIcon: {hash}} = await (await read("")).json();
      if (!hash) return {hash};
      const response = await read("/icon/" + hash), bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(createHash("sha256").update(bytes).digest("hex").slice(0, 32), hash);
      assert.deepEqual(traces(bytes), [], "No member may receive where the photo was taken");
      host.rememberMedia(hash);
      return {hash, src: `data:${response.headers.get("content-type")};base64,${bytes.toString("base64")}`};
    }
    const pictures = [];
    const puts = index => [host, garden][index].received.filter(row => row.via !== "ownership assertion" && row.path === base[index] + "/settings/icon");
    const lost = async hash => assert.equal((await host.request("picture assertion", base[0] + "/icon/" + hash)).status, 404,
      "The host must no longer serve the earlier picture");
    async function save(view, index = 0) {
      const {hash} = await picture(index), before = puts(index).length;
      await button(view.dialog, "Save changes").click();
      await view.dialog.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
      pictures[index] = await picture(index);
      assert.notEqual(pictures[index].hash, hash, "Saving must change the picture");
      assert.deepEqual(puts(index).slice(before).map(row => [row.via, row.status]), [[view.via, 200]]);
      const sent = Buffer.from(JSON.parse(puts(index).at(-1).body).data, "base64");
      assert.deepEqual(chunks(sent).filter(name => !["IHDR", "sRGB", "IDAT", "IEND"].includes(name)), [], "Only pixels may be sent");
    }
    // The sign-in or join screen of someone who is no member yet.
    async function stranger(view, index, name) {
      const image = view.page.locator(".ic-membership").filter({hasText: name}).locator("img.ic-community-picture");
      await view.client.eventually(() => image.evaluateAll(images => images.map(image => image.naturalWidth > 0 && image.getAttribute("src"))),
        [pictures[index].src], "The picture must be on the screen before joining");
    }
    async function enter(view, actor, index, name) {
      const line = [host, garden][index];
      await view.client.pin(index).click();
      await button(view.page, "Sign in to join").waitFor();
      if (pictures[index]) {
        await stranger(view, index, name);
        assert.ok(!line.received.some(row => row.via === view.via && row.headers.authorization), "The picture must not need a sign-in");
      }
      await approveSignIn(view.options(index));
      if (pictures[index]) {
        await button(view.page, "Join community").waitFor();
        await stranger(view, index, name);
        assert.ok(!line.received.some(row => row.via === view.via && row.path === base[index] + "/membership/join"));
      }
      // The fixture owner has already joined the first community as this Alice.
      await joinIfOffered(view.client, actor === "alice" && index === 0 ? actor : undefined);
    }
    const connect = async (view, index) => {
      const line = [host, garden][index], at = line.received.length;
      await view.client.pin(index).click();
      await view.wait(() => line.received.slice(at).some(row => view.reads(row, index) &&
        row.path.split("?")[0] === base[index] + "/directory" && row.status === 200), "The selected community must load");
      await view.client.room("general").waitFor();
    };
    // The community on the screen goes on by itself. A click on its icon would load nothing, and often
    // comes after the reading that is checked here. So count from before the restart, without a click.
    const resumed = async (view, {socket, events}) => {
      await view.wait(() => !!view.socket() && view.socket() !== socket && !!view.notice(events, "ready"), "The open community must connect again by itself");
      await view.wait(() => host.received.slice(view.notice(events, "ready").requests).some(row => view.reads(row) &&
        row.path.split("?")[0] === base[0] + "/directory" && row.status === 200), "The open community must read the directory again by itself");
      await view.client.room("general").waitFor();
      for (const name of ["Check again", "Sign in to join"]) assert.equal(await button(view.page, name).count(), 0, "A restart must sign nobody out");
    };
    async function memberMenu(view, target, isOwner) {
      await view.openMenu(target);
      const ids = await view.client.menu.locator(staff).evaluateAll(items => items.map(item =>
        item.id.match(/(?:intercord-transfer|ic-\w+)$/)?.[0]).sort());
      assert.deepEqual(ids, isOwner ? ["ic-ban", "ic-kick", "ic-timeout", "intercord-transfer"] : []);
      await view.client.closeMenu();
    }
    async function serverMenu(view, owns, index = 0) {
      await view.openMenu(null, index);
      const items = await view.client.menuItems();
      assert.deepEqual(items.filter(item => ["Server Settings", "Leave Server"].includes(item)), [owns ? "Server Settings" : "Leave Server"]);
      await view.client.closeMenu();
    }
    async function live(change, check, initiator, statuses = [200]) {
      const sockets = users.map(view => view.socket());
      assert.ok(sockets.every(Boolean), "Both members must be connected before the change");
      for (const {page} of users) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
      try {
        await Promise.all(users.map(({page}) => page.clock.runFor(2000)));
        await alice.wait(() => host.received.every(row => !users.some(view => view.reads(row)) || row.status !== "no answer"),
          "Earlier catalog and ownership reads must finish before changing state");
        const at = host.events.length, before = host.received.length, started = Date.now();
        await change();
        await Promise.all(users.map(async view => {
          await view.wait(() => !!view.notice(at, "event"), "The host must send a live catalog notice");
          const after = view.notice(at, "event").requests;
          if (view !== initiator) assert.ok(!host.received.slice(before, after).some(row => view.reads(row)),
            "No observer read may begin before the live notice");
          await view.page.clock.runFor(2000);
          await view.wait(() => host.received.slice(after).some(row => view.reads(row) &&
            row.path.split("?")[0] === base[0] + "/directory" && statuses.includes(row.status)), "The directory read must follow the notice");
        }));
        await check();
        assert.ok(Date.now() - started < 5000 && users.every((view, index) => view.socket() === sockets[index]),
          "The change must render within five seconds using the original sockets and paused clocks");
      } finally {
        await Promise.all(users.map(({page}) => page.clock.resume()));
      }
    }

    for (const {client} of users) await client.discordChannel();
    await enter(alice, "alice", 0);
    const holiday = await cameraPhoto(alice.page, colors.green);
    host.rememberMedia(filename);
    assert.deepEqual(await picture(0), {hash: null});
    await alice.settings();
    await alice.pick(holiday);
    assert.equal(puts(0).length, 0, "Choosing a photo must send nothing");
    await save(alice);
    await close(alice);
    await alice.client.eventually(() => colorOf(alice.client.pin(0).locator("img")), "green", "The picture must be the middle square of the photo");
    await enter(bob, "bob", 0, "Retro Games");
    host.rememberDirectory(await host.owner.directory());
    const charlie = await host.openMember("charlie");
    const third = host.received.findLast(row => row.via === "fixture owner" && row.path.split("?")[0] === base[0] + "/directory").headers.authorization;
    const [aa, bb] = await Promise.all(users.map(view => ownership(view.auth())));
    const a = {member: aa.owner, generation: 1}, b = aa.targets.find(target => target.member !== charlie.memberId);
    const c = aa.targets.find(target => target.member === charlie.memberId);
    assert.deepEqual(aa, {owner: a.member, revision: 0, targets: [b, c].sort((x, y) => x.member < y.member ? -1 : 1)});
    assert.deepEqual(bb, {owner: a.member, revision: 0, targets: []});
    assert.equal(a.member, host.owner.memberId);
    assert.deepEqual([b.generation, c.generation], [1, 1]);
    const unchanged = async (work, keep = states => states) => {
      const before = keep(await host.ownershipState());
      await work();
      assert.deepEqual(keep(await host.ownershipState()), before, "The refused action must leave the stored state unchanged");
    };
    await unchanged(async () => assert.deepEqual(await transfer(alice.auth(), b, 0, 403), denied));

    stage = "second community";
    for (const view of users) {
      await enter(view, view === bob ? "bob" : "alice", 1, neighbour.name);
      if (view === alice) {
        await alice.settings(1);
        await alice.pick(photo("yellow"));
        await save(alice, 1);
        await close(alice);
        await alice.client.eventually(() => colorOf(alice.client.pin(1).locator("img")), "yellow", "The second community must have its own picture");
      }
      await view.wait(() => garden.received.some(row => view.reads(row, 1) && row.status === 200), "The second community must open");
    }
    const [gardenAlice, gardenBob] = await Promise.all(users.map(view => ownership(view.auth(1), 1)));
    assert.deepEqual(gardenBob, {owner: gardenAlice.owner, revision: 0, targets: []});
    assert.deepEqual(gardenAlice, {owner: gardenAlice.owner, revision: 0,
      targets: [{member: gardenAlice.targets[0]?.member, generation: 1}]});
    const {member: gardenMember} = gardenAlice.targets[0];
    assert.deepEqual(await consent(bob.auth(1), 0, 1), {member_id: gardenMember, target_generation: 1, revision: 0});
    const gardenPost = "Fixture second community retained message";
    const {id: gardenMessage} = await request(alice.auth(1), general, "POST", {content: gardenPost, nonce: randomUUID()}, 200, 1);
    // Both have the channel open. What they have read is stored too, so take the snapshot after that.
    for (const view of users) await view.wait(async () => (await request(view.auth(1), "/read-state", "GET", undefined, 200, 1))
      .positions.some(({channel, message}) => channel === "general" && message === gardenMessage),
    "Both members must have saved that they read the second community's message");
    const gardenAnswers = () => Promise.all([...users.flatMap(view => ["/directory", "/ownership", general, ...(view === alice ? ["/roles", "/settings"] : [])]
      .map(path => request(view.auth(1), path, "GET", undefined, 200, 1))), picture(1)]);
    const other = await gardenAnswers(), [, otherRows, otherProofs] = await host.ownershipState(true);
    assert.ok(otherProofs.length >= 2, "Both signed-in second-community members must leave proof receipts");
    const [primaryMember, gardenRecipient] = [
      (await host.owner.directory()).members.find(({id}) => id === b.member),
      other[0].buckets.flatMap(({members}) => members).find(({id}) => id === gardenMember)
    ];
    assert.ok(primaryMember?.discordId && primaryMember.discordId === gardenRecipient?.discordId,
      "The second-community consent must come from the same signed-in Discord account");
    assert.deepEqual(other[2].messages.map(message => message.content), [gardenPost]);
    for (const {head: {channels, roles}, buckets} of [other[0], other[5]]) {
      host.rememberDirectory({channels, categories: []});
      for (const member of buckets.flatMap(bucket => bucket.members)) host.rememberForumData(member.id, member.name);
      host.rememberForumData(...roles.map(role => role.id));
    }
    host.rememberForumData(brand.name, brand.description, neighbour.name, neighbour.communityId, gardenAlice.owner, gardenMember, gardenPost);
    await Promise.all(users.map(view => connect(view, 0)));

    stage = "settings and live branding";
    for (const view of users) await view.client.pin(0).locator("img.ic-community-picture").waitFor();
    const current = await request(alice.auth(), "/settings");
    const settings = ({revision, ...from}, values) => ({revision, from, ...values, request_id: randomUUID()});
    await serverMenu(bob, false);
    await unchanged(async () => {
      assert.deepEqual(await request(bob.auth(), "/settings", "GET", undefined, 403), denied);
      assert.deepEqual(await request(bob.auth(), "/settings", "PUT", settings(current, brand), 403), denied);
    });
    const editor = await alice.settings();
    await editor.getByRole("textbox", {name: "Server name", exact: true}).fill(brand.name);
    await editor.getByRole("textbox", {name: "Description", exact: true}).fill(brand.description);
    await editor.getByText("Require an invite to join", {exact: true}).click();
    await Promise.all(users.map(({page}) => page.clock.install()));
    // Everything that the community's place in the sidebar shows from here on.
    for (const {page} of users) await page.evaluate(address => {
      const seen = window.intercordPictures = [];
      const look = () => {
        const pin = [...document.querySelectorAll(".ic-rail-icon")].find(icon => icon.getAttribute("aria-label").endsWith(" · " + address));
        const shown = pin?.querySelector("img.ic-community-picture")?.getAttribute("src") ?? "no picture";
        if (seen.at(-1) !== shown) seen.push(shown);
      };
      look();
      new MutationObserver(look).observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ["src"]});
    }, acceptanceTarget.address);
    const shown = async (view, expected) => {
      const names = new Map(expected.map(({src}, index) => [src, index]));
      assert.deepEqual((await view.page.evaluate(() => window.intercordPictures)).map(src => names.get(src) ?? src.slice(0, 40)), [...expected.keys()],
        "The sidebar must show each picture once, and the old one until the new one is there");
    };
    await live(() => button(editor, "Save changes").click(), () => Promise.all(users.map(async view => {
      await view.page.locator(".ic-guild-header").filter({hasText: brand.name}).waitFor();
      await view.branding(brand, pictures);
      await shown(view, pictures.slice(0, 1));
    })), alice);
    const [first] = pictures;
    await alice.pick(photo("blue"));
    await live(() => save(alice), () => Promise.all(users.map(async view => {
      // Each client waits up to four seconds after it read of the change, so that not all of them load at once.
      await view.page.clock.runFor(4000);
      await view.branding(brand, pictures);
      await shown(view, [first, pictures[0]]);
      assert.equal(await colorOf(view.client.pin(0).locator("img")), "blue");
    })), alice, [200, 304]);
    await lost(first.hash);
    const updated = {revision: current.revision + 1, ...brand};
    assert.deepEqual(await request(alice.auth(), "/settings"), updated);
    await close(alice);
    for (const view of users) {
      const socket = view.socket(), at = host.events.length;
      socket.terminate();
      await view.wait(() => !!view.socket() && view.socket() !== socket && !!view.notice(at, "ready"), "Vesktop must reconnect");
      await view.wait(() => host.received.slice(view.notice(at, "ready").requests).some(row => view.reads(row) &&
        row.path.split("?")[0] === base[0] + "/directory" && [200, 304].includes(row.status)), "Reconnect must reread the directory");
      await view.branding(brand, pictures);
    }

    stage = "missing, foreign and stale consent";
    await unchanged(async () => assert.deepEqual(await transfer(alice.auth(), b, 0, 403), denied));
    await consent(bob.auth(), 0);
    await consent(third, 0);
    await move(alice.auth(), c, 0);
    await consent(alice.auth(), 1);
    const back = host.received.length;
    await move(third, a, 1);
    // The worker retires stale consent and advances its transaction fence.
    await unchanged(async () => assert.deepEqual(await transfer(alice.auth(), b, 2, 403), denied),
      ([{ownership_consents: _consents, chat_counters: _fence, ...one}, two, proofs]) => [one, two, proofs]);
    assert.deepEqual(await ownership(bob.auth()), {owner: a.member, revision: 2, targets: []});
    for (const view of users) await view.wait(() => host.received.slice(back).some(row => row.via === view.via &&
      row.path === base[0] + "/ownership" && row.status === 200), "Both profiles must read the restored owner");
    await alice.openMenu(b.member);
    await alice.client.choose(transferTitle);
    const offer = alice.page.getByRole("alertdialog", {name: transferTitle});
    assert.ok(await button(offer, "Confirm transfer").isDisabled());
    await offer.getByRole("checkbox").check();
    await unchanged(async () => {
      const before = host.received.length;
      await confirm(alice, button(offer, "Confirm transfer"));
      await offer.getByText(/the member may not have agreed yet/i).last().waitFor();
      assert.deepEqual(host.received.slice(before).filter(row => row.via === alice.via &&
        row.path === base[0] + "/ownership/transfer").map(row => row.status), [403]);
    });
    await close(alice, offer);
    await bob.openMenu(a.member);
    await bob.client.choose("Agree to become the owner");
    const prompt = bob.page.getByRole("alertdialog", {name: "Agree to become the owner"});
    await prompt.getByText(new RegExp(brand.name)).waitFor();
    await confirm(bob, button(prompt, "Agree"));
    await prompt.getByRole("status").filter({hasText: "You agreed."}).waitFor();
    assert.deepEqual(await ownership(bob.auth()), {owner: a.member, revision: 2, targets: []});
    await close(bob, prompt);

    stage = "live transfer and revocation";
    await memberMenu(alice, b.member, true);
    await alice.settings();
    await alice.pick(photo("green"));
    const uploads = puts(0).length;
    await live(() => move(alice.auth(), b, 2), async () => {
      await editor.getByRole("status").filter({hasText: "You can no longer change these settings."}).waitFor();
      const state = await memberPageState(alice.page, {absent: ["Server name", "Require an invite to join", "Upload Image"],
        controlLabels: ownerControls.source, extra: [".ic-settings-screen", staff, '[id$="intercord-settings"], [id*="intercord-edit-channel"], [id*="intercord-create-channel"], [id*="intercord-delete-channel"]'],
        permitted: [".ic-channel", ".ic-members", ".ic-message", ".ic-composer", "[contenteditable=true]", "[role=textbox]:not(.ic-settings-screen *)"]});
      assert.deepEqual(state, {hasData: false, controls: 0}, "The entire former-owner page must lose its owner controls");
    });
    await close(alice);
    assert.equal(puts(0).length, uploads, "The former owner's chosen picture must not be sent");
    async function permissions() {
      const owned = await ownership(bob.auth());
      assert.equal(owned.owner, b.member);
      assert.deepEqual(await ownership(alice.auth()), {owner: b.member, revision: owned.revision, targets: []});
      await serverMenu(alice, false);
      await serverMenu(bob, true);
      await memberMenu(alice, b.member, false);
      await memberMenu(alice, c.member, false);
      await memberMenu(bob, a.member, true);
      const edited = await request(bob.auth(), "/settings");
      const {revision, roles, assignments, channels} = await request(bob.auth(), "/roles");
      assert.deepEqual(edited, updated);
      const changedRoles = {revision, assignments, channels, roles: [...roles, {
        id: randomUUID(), name: "Fixture Extra", position: roles.length, color: null, hoist: false, permissions: "0"
      }]};
      host.rememberForumData(changedRoles.roles.at(-1).id);
      const channel = {name: "fixture-owner-channel", type: "text", parent: null};
      await unchanged(async () => {
        for (const [path, method, body] of [
          ["/settings"], ["/audit-log"], ["/invites"], ["/role-settings"], ["/automod"], ["/roles"], ["/bans"], ["/moderation/timeouts"], ["/channel-settings/general"],
          ["/settings", "PUT", settings(edited, {...brand, name: "Fixture refused rename"})],
          ["/settings/icon", "PUT", {from: pictures[0].hash, request_id: randomUUID(), data: photo("green").buffer.toString("base64")}],
          ["/settings/icon", "PUT", {from: pictures[0].hash, request_id: randomUUID(), data: null}],
          ["/roles", "PUT", changedRoles], ["/channel-settings", "POST", {...channel, request_id: randomUUID()}],
          ["/moderation/kicks", "POST", {target: c.member, target_generation: c.generation, request_id: randomUUID()}],
          ["/moderation/timeouts", "POST", {target: c.member, target_generation: c.generation, duration_seconds: 60, request_id: randomUUID()}],
          ["/bans", "POST", {target: c.member, request_id: randomUUID()}]
        ]) assert.deepEqual(await request(alice.auth(), path, method, body, 403), denied);
        assert.deepEqual(await transfer(alice.auth(), c, owned.revision, 403), denied);
      });
      return {edited, changedRoles, channel};
    }
    await consent(third, 3);
    const {edited, changedRoles, channel} = await permissions();
    await request(bob.auth(), "/settings", "PUT", settings(edited, {...brand, direct: true}));
    Object.assign(updated, {revision: edited.revision + 1, direct: true});
    await request(bob.auth(), "/roles", "PUT", changedRoles);
    await request(bob.auth(), "/channel-settings", "POST", {...channel, request_id: randomUUID()});
    await request(bob.auth(), "/moderation/timeouts", "POST",
      {target: a.member, target_generation: a.generation, duration_seconds: 600, request_id: randomUUID()});
    await request(bob.auth(), "/moderation/timeout-removals", "POST",
      {target: a.member, target_generation: a.generation, request_id: randomUUID()});
    const {hash: earlier} = pictures[0];
    await bob.settings();
    await bob.pick(photo("purple"));
    await save(bob);
    await close(bob);
    for (const view of users) {
      await view.branding(brand, pictures);
      assert.equal(await colorOf(view.client.pin(0).locator("img")), "purple", "The new owner's picture must reach both");
    }
    await lost(earlier);
    assert.deepEqual(await gardenAnswers(), other, "Both second-community sessions must still see the full original state");
    const stored = await host.ownershipState();
    assert.deepEqual(stored[1], otherRows, "All second-community collections must remain unchanged");
    assert.deepEqual(stored[2], otherProofs, "Second-community proof receipts must remain unchanged");

    for (const command of ["restart", "restore"]) {
      stage = command;
      const previous = users.map(view => [view.auth(), view.auth(1)]);
      const beforeRestart = [host, garden].map(line => line.received.length);
      const open = users.map(view => ({socket: view.socket(), events: host.events.length}));
      assert.ok(open.every(({socket}) => socket), "Both members must have the first community open before the host stops");
      await host.restart(command);
      const [primary, secondary, receipts] = await host.ownershipState();
      assert.deepEqual([primary, secondary], stored.slice(0, 2), "A " + command + " must retain the stored data of both communities");
      // By the second time, the sign-ins after the restart have added receipts of their own.
      assert.deepEqual(command === "restart" ? receipts : receipts.filter(proof => otherProofs.includes(proof)), otherProofs,
        "A " + command + " must retain the original proof receipts");
      for (const [position, view] of users.entries()) {
        for (const [index, token] of previous[position].entries()) {
          // Only the community that was restored has lost its sign-ins.
          const kept = command === "restart" || index === 1;
          await request(token, "/directory", "GET", undefined, kept ? 200 : 401, index);
          if (kept) {
            if (index) await connect(view, index);
            else await resumed(view, open[position]);
            continue;
          }
          await button(view.page, "Check again").or(button(view.page, "Sign in to join")).first().waitFor();
          if (await button(view.page, "Check again").isVisible()) await button(view.page, "Check again").click();
          await approveSignIn(view.options(index));
          await view.client.room("general").waitFor();
          await view.wait(() => [host, garden][index].received.some(row => view.reads(row, index) &&
            row.status === 200 && row.headers.authorization !== token), "Re-sign-in must open a new session");
        }
      }
      assert.ok([host, garden].every((line, index) => !line.received.slice(beforeRestart[index])
        .some(row => row.path === base[index] + "/membership/join")), "Both memberships must resume without joining again");
      assert.deepEqual(await gardenAnswers(), other, "Second-community answers must survive the restart");
      await serverMenu(alice, true, 1);
      await Promise.all(users.map(view => connect(view, 0)));
      assert.deepEqual(await picture(0), pictures[0], "The host must serve the same picture again");
      await Promise.all(users.map(view => view.branding(brand, pictures)));
      const [one, two, proofs] = await host.ownershipState();
      assert.deepEqual([one, two], stored.slice(0, 2), "Both communities' stored state must survive re-sign-in");
      assert.deepEqual(proofs.filter(proof => otherProofs.includes(proof)), otherProofs, "Re-sign-in must preserve every original proof receipt");
      await permissions();
    }

    stage = "a stranger after the restore";
    // Both open profiles kept their copy of the picture. This one has never seen it.
    const visitor = screen(await openSecond({via: "third desktop"}), host, "visitor");
    await visitor.client.discordChannel();
    await visitor.client.pin(0).click();
    await button(visitor.page, "Sign in to join").waitFor();
    await stranger(visitor, 0, brand.name);
    assert.equal(await colorOf(visitor.client.pin(0).locator("img")), "purple");
    assert.ok(!host.received.some(row => row.via === visitor.via && row.headers.authorization));

    stage = "audit log and last transfer";
    await bob.settings();
    await button(bob.dialog, "Audit Log").click();
    const entries = bob.dialog.locator(".ic-audit-head");
    await entries.first().waitFor();
    for (const entry of await entries.all()) await entry.click();
    const changes = bob.dialog.locator("li").filter({has: bob.page.locator(".ic-audit-head")}).filter({hasText: "Changed the server icon"});
    assert.deepEqual((await changes.allInnerTexts()).map(text => text.includes("Starlight")), [false, true, true],
      "The audit log must name the new owner once and the former owner twice, newest first");
    await close(bob);
    for (const row of [host, garden].flatMap(line => line.received)) {
      assert.deepEqual(traces([row.path, JSON.stringify(row.raw), row.body ?? ""].join("\n")), [], "No request to a host may hold anything of the photo's metadata");
    }
    await bob.openMenu(c.member);
    await bob.client.choose(transferTitle);
    const accepted = bob.page.getByRole("alertdialog", {name: transferTitle});
    await accepted.getByRole("checkbox").check();
    await confirm(bob, button(accepted, "Confirm transfer"));
    await accepted.waitFor({state: "hidden"});
    assert.deepEqual(await ownership(bob.auth()), {owner: c.member, revision: 4, targets: []});
    await serverMenu(bob, false);
    assert.deepEqual(await request(bob.auth(), "/settings", "GET", undefined, 403), denied);
    assert.deepEqual((await host.ownershipState())[1], otherRows, "The second community must remain unchanged");
  }
}
