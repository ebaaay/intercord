import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {approveSignIn, joinIfOffered, signIn} from "./sign-in.mjs";

export const title = "Signed-in attachment upload, download and revocation in Vesktop";
export const limit = 240_000;
export const operator = (host, options) => startMemberOperator(host, {
  ...options, extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]
});

const base = "/v1/communities/" + acceptanceTarget.id;
const room = "arcade-fixture", anchor = "Fixture media room", post = "Fixture message with two files";
const button = (page, name) => page.getByRole("button", {name, exact: typeof name === "string"});
const route = row => row.path.split("?")[0];
const file = (name, buffer, mimeType = "text/plain") => ({name, buffer, mimeType});
const png = file("fixture-media-pixel.png", Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64"), "image/png");
const note = file("fixture-media-note.txt", Buffer.from("Attachment bytes, not the message text.\n"));
const large = file("fixture-media-oversize.txt", Buffer.alloc(1_048_577, 65));
const queued = [1, 2, 3].map(number => file(`fixture-media-count-${number}.txt`, Buffer.from(`Count sample ${number}`)));

export async function run({operators: [host], openSecond, ...first}) {
  const {owner, second: channel} = host;
  const messages = `/channels/${channel}/messages`, attachments = "/attachments";
  const get = id => attachments + "/" + id;
  const stored = host.messages(channel);
  const seed = await stored.post(anchor);
  const second = await openSecond();
  const {client: admin} = first, {client: member} = second;
  const memberSignIn = {...second, operator: host, actor: "bob"};
  await signIn({...first, operator: host, actor: "alice"});
  await signIn(memberSignIn);
  const screenRequests = (screen, from = 0, to) => host.received.slice(from, to).filter(row => row.via === screen.bridge.via);
  const bearer = (via, from = 0) => host.received.slice(from).findLast(row => row.via === via && row.method === "GET" &&
    route(row) === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization;
  const memberAuth = () => bearer(second.bridge.via);
  const adminAuth = bearer(first.bridge.via);
  assert.ok(adminAuth && memberAuth(), "Both Vesktop profiles must have active sessions");
  const target = (await owner.directory()).members.find(row => row.id !== owner.memberId);
  assert.ok(target, "The ordinary member must be in the directory");
  const request = (authorization, path, method = "GET", body) => host.request("media assertion", base + path, {
    method, headers: {...authorization && {authorization}, ...body && {"content-type": "application/json"}},
    body: body && JSON.stringify(body)
  });
  async function answer(response, status, label) {
    if (response.status !== status || status >= 400) {
      await response.body?.cancel();
      assert.equal(response.status, status, label);
      return;
    }
    return response.json();
  }
  const upload = (sample, auth = memberAuth()) => request(auth, attachments, "POST", {
    channel, nonce: randomUUID(), filename: sample.name, contentType: sample.mimeType, data: sample.buffer.toString("base64"), scoped: true
  });
  const unchanged = async (before, label) => assert.ok(isDeepStrictEqual(await host.mediaAudit(), before), label);
  const directory = row => row.method === "GET" && route(row) === base + "/directory";
  const history = row => row.method === "GET" && route(row) === base + messages;
  const isMessage = event => event.op === "message" && event.channel === channel;
  const isCatalog = event => event.op === "event" && event.kind === "update";
  async function live(screens, write, kind, read, check, spread = 0) {
    const sockets = screens.map(screen => host.desktopSockets(screen.bridge.via).find(socket => socket.readyState === socket.OPEN));
    assert.ok(sockets.every(Boolean), "Live media assertions need established sockets");
    for (const {client: {page}} of screens) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    try {
      const from = host.events.length, before = host.received.length;
      await write();
      await Promise.all(screens.map(async screen => {
        let notice;
        await screen.client.eventually(() => !!(notice = host.events.slice(from).find(event => event.via === screen.bridge.via && kind(event))),
          true, "The host must send a live media invalidation");
        assert.ok(!screenRequests(screen, before, notice.requests).some(read), "A periodic read cannot precede the live invalidation");
        if (spread) await screen.client.page.clock.runFor(spread);
        await screen.client.eventually(() => screenRequests(screen, notice.requests).some(row => read(row) && row.status === 200),
          true, "The live invalidation must cause a successful read with polling paused");
      }));
      await check();
    } finally {
      for (const {client: {page}} of screens) await page.clock.resume();
    }
  }
  const names = [png, note].map(sample => sample.name);
  host.rememberMedia(...names, large.name, ...queued.map(sample => sample.name));
  const attach = button(member.page, "Attach files");
  const send = button(member.page, "Send with attachments");
  const selected = () => member.page.getByRole("list", {name: "Selected attachments"}).locator("bdi").allTextContents();
  const complaint = member.page.getByRole("alert").filter({hasText: /Choose up to 2 nonempty files, each no larger than 1 MiB/});
  async function choose(samples) {
    const dialog = member.page.waitForEvent("filechooser");
    await attach.click();
    await (await dialog).setFiles(samples);
  }
  async function openRoom(client) {
    await client.openRoom(room);
    await client.eventually(() => client.rows.count(), 1, "The media room must start with just its anchor");
  }
  await Promise.all([openRoom(admin), openRoom(member)]);
  await attach.waitFor();
  for (const screen of [first, second]) {
    await screen.client.eventually(() => host.events.some(event => event.via === screen.bridge.via && event.op === "ready"),
      true, "Both members must receive live notices");
    await screen.client.page.clock.install();
  }
  await member.composer.click();
  await member.page.keyboard.type(post);
  const initial = await host.mediaAudit();
  for (const samples of [[large], queued]) {
    const before = host.received.length;
    await choose(samples);
    await complaint.waitFor();
    assert.deepEqual(await selected(), [], "The picker must reject the entire invalid selection");
    assert.equal(await member.composer.innerText(), post, "A rejected selection must keep the typed draft");
    assert.ok(!screenRequests(second, before).some(row => row.method === "POST" && [base + attachments, base + messages].includes(route(row))),
      "A rejected selection must not upload or send");
    await unchanged(initial, "A rejected selection must leave MongoDB and the object directory unchanged");
    await choose([note]);
    await button(member.page, "Remove " + note.name).click();
    await complaint.waitFor({state: "hidden"});
  }
  await answer(await upload(large), 422, "The host must reject a file one byte over the operator limit");
  await unchanged(initial, "An oversized host request must not store an attachment, receipt or object");
  const pending = [];
  for (const sample of queued) pending.push((await answer(await upload(sample), 200, "Each count fixture must fit by itself")).attachment.id);
  host.rememberMedia(...pending);
  const beforeCount = await host.mediaAudit();
  assert.equal(beforeCount.attachments.length - initial.attachments.length, queued.length, "The count test needs three real pending uploads");
  await answer(await request(memberAuth(), messages, "POST", {content: post, nonce: randomUUID(), attachments: pending}), 422,
    "The host must reject three distinct attachments on a two-attachment message");
  await unchanged(beforeCount, "A refused post must not change existing uploads or add messages, receipts or objects");

  const deny = (from, to) => host.deny(channel, String(from), String(to));
  const rights = async (write, offered, check = async () => {}) => live([second], write, isCatalog, directory, async () => {
    await member.eventually(() => attach.count(), offered ? 1 : 0, "The attachment action must match current permissions");
    await check();
  }, 2000);
  const attachBit = 1 << 15, viewBit = 1 << 10;
  await rights(() => deny(0, attachBit), false, async () => {
    assert.equal(await member.composer.innerText(), post, "Revoking only file uploads must leave the typed draft usable");
    assert.equal(await member.page.locator('input[type="file"]').count(), 0, "No picker may remain without ATTACH_FILES");
  });
  await answer(await upload(note), 403, "The host must deny direct upload without ATTACH_FILES");
  await unchanged(beforeCount, "Revoked upload permission must not allow storage");
  await rights(() => deny(attachBit, 0), true);
  async function moderate(path, extra = {}) {
    const current = (await owner.directory()).members.find(row => row.id === target.id);
    return answer(await request(adminAuth, "/moderation/" + path, "POST", {
      target: target.id, target_generation: current.generation, request_id: randomUUID(), reason: "Fixture media moderation", ...extra
    }), 200, "The signed-in owner must be able to moderate the uploader");
  }
  await rights(() => moderate("timeouts", {duration_seconds: 60}), false, async () => {
    assert.equal(await member.composer.count(), 0, "A timeout must remove the composer and its upload controls");
  });
  await answer(await upload(note), 403, "The host must deny direct upload during a timeout");
  await unchanged(beforeCount, "A timed-out upload must not allow storage");
  await rights(() => moderate("timeout-removals"), true);
  await member.eventually(() => member.composer.innerText(), post, "The draft must return after the timeout");

  await choose([png, note]);
  await member.eventually(selected, names, "The native picker must select both files in order");
  const {promise, resolve} = Promise.withResolvers();
  second.bridge.faults.attachmentReceipt = promise;
  const started = host.received.length;
  try {
    await send.click();
    await member.page.getByRole("progressbar", {name: /^Upload of fixture-media-/}).waitFor();
    await member.eventually(() => screenRequests(second, started).some(row => route(row) === base + attachments && row.status === 200),
      true, "Upload progress must be visible while a real stored receipt is held");
    assert.equal(await member.page.getByRole("progressbar").count(), 1, "The pending upload must expose its progress");
    assert.ok(!screenRequests(second, started).some(row => route(row) === base + messages && row.method === "POST"),
      "The message must wait for the upload receipts");
    await live([first], () => resolve(), isMessage, history, async () => {
      await admin.eventually(() => admin.rows.count(), 2, "Exactly one new message must appear live");
      const image = admin.row(post).locator(".ic-picture img");
      await image.waitFor();
      await admin.eventually(() => image.evaluate(node => node.src.startsWith("blob:") && node.complete && node.naturalWidth === 1),
        true, "The owner must render the original picture through a local blob");
    });
  } finally {
    resolve();
    delete second.bridge.faults.attachmentReceipt;
  }
  const reads = screenRequests(second, started);
  assert.deepEqual(reads.filter(row => route(row) === base + attachments && row.method === "POST")
    .map(row => [JSON.parse(row.body).filename, row.status]), names.map(name => [name, 200]), "Only the two selected files must upload");
  const posts = reads.filter(row => route(row) === base + messages && row.method === "POST");
  assert.deepEqual(posts.map(row => [JSON.parse(row.body).content, row.status]), [[post, 200]], "Both uploads must produce one post");
  const ids = JSON.parse(posts[0].body).attachments;
  host.rememberMedia(...ids);
  const page = await answer(await request(adminAuth, messages + "?attachments=1"), 200, "The owner must read attachment history");
  const [sent, original] = page.messages;
  assert.deepEqual(page.messages.map(row => [row.id, row.content]), [[sent.id, post], [seed.id, anchor]], "The host must store the complete two-message history");
  assert.equal(original.attachments?.length ?? 0, 0, "The original message must be unchanged");
  assert.deepEqual(sent.attachments.map(row => [row.id, row.filename]), ids.map((id, index) => [id, names[index]]));
  assert.ok(screenRequests(first).some(row => row.path === base + get(ids[0]) && row.method === "GET" && row.status === 200),
    "Vesktop's preview must fetch the picture from this community's host");
  const verifyBytes = async (auth, index) => {
    const {attachment} = await answer(await request(auth, get(ids[index])), 200, "The owner must retain access to the posted file");
    assert.deepEqual(Buffer.from(attachment.data, "base64"), [png, note][index].buffer, "The host must return the original bytes");
  };
  await verifyBytes(adminAuth, 0);
  const cdp = await first.session.browser.newBrowserCDPSession();
  try {
    await cdp.send("Browser.setDownloadBehavior", {behavior: "allowAndName", downloadPath: first.session.downloadDirectory, eventsEnabled: true});
    const started = once(cdp, "Browser.downloadWillBegin", {signal: AbortSignal.timeout(15_000)});
    started.catch(() => {});
    const downloads = new Map();
    cdp.on("Browser.downloadProgress", event => downloads.set(event.guid, event.state));
    await button(admin.page, new RegExp("^Download " + RegExp.escape(note.name))).click();
    const [{guid, suggestedFilename}] = await started;
    assert.equal(suggestedFilename, note.name, "The downloaded file must keep its name");
    await admin.eventually(() => downloads.get(guid), "completed", "Vesktop must complete the file download");
    assert.deepEqual(await readFile(join(first.session.downloadDirectory, guid)), note.buffer, "The saved file must match byte for byte");
  } finally {
    await cdp.detach();
  }

  const known = ids[0], unknown = "att-" + "0".repeat(64);
  const refused = async (auth, status, label) => {
    const responses = [];
    for (const id of [known, unknown]) {
      const response = await request(auth, get(id));
      responses.push([response.status, response.headers.get("content-type"), await response.text()]);
    }
    assert.ok(responses.every(([code]) => code === status) && isDeepStrictEqual(...responses), label);
  };
  const absent = [post, sent.id, ...names, ...ids];
  const clean = (client, kicked = false) => client.eventually(() => memberPageState(client.page, {
    absent, permitted: kicked ? [] : [".ic-channel", ".ic-members", ".ic-message", ".ic-composer", "[contenteditable=true]", "textarea", "[role=textbox]"],
    extra: [".ic-message-attachments", ".ic-picture", '[aria-label^="Open picture "]']
  }), {hasData: false, controls: 0}, "Revocation must remove media data and controls everywhere on the page");
  const fresh = async () => {
    const from = host.received.length;
    const session = await host.openMember("bob", target.id);
    const auth = bearer("fixture owner", from);
    assert.ok(auth && auth !== memberAuth(), "The member must obtain a distinct authenticated session");
    return {auth, close: session.close};
  };
  const inactive = async actor => {
    const from = host.received.length;
    const session = await host.openMember(actor, undefined, true);
    const resumes = host.received.slice(from).filter(row => row.via === "fixture owner" && row.path === base + "/membership/resume");
    assert.deepEqual(resumes.map(row => row.status), [200], "An inactive account must finish sign-in without joining");
    assert.ok(session.memberId && !bearer("fixture owner", from), "An inactive sign-in must not acquire a member session");
    session.close();
  };
  await refused(undefined, 401, "A stranger must not distinguish a known file from a nonexistent one");
  await inactive("charlie");
  await refused(`Bearer ${"0".repeat(64)}`, 401, "An unknown session must not distinguish attachment IDs");
  await member.row(post).locator(".ic-picture img").waitFor();
  assert.ok(screenRequests(second).some(row => row.path === base + get(known) && row.status === 200), "The uploader must previously retrieve the captured picture ID");
  const beforeView = memberAuth();
  await rights(() => deny(0, viewBit), false, () => clean(member));
  await refused(beforeView, 403, "The previous member session must lose access to the hidden picture");
  const hidden = await fresh();
  await refused(hidden.auth, 403, "A new member session must not recover hidden media");
  hidden.close();
  await verifyBytes(adminAuth, 0);
  await live([second], () => deny(viewBit, 0), isCatalog, directory,
    () => member.room(room).waitFor(), 2000);
  await member.openRoom(room);
  await member.row(post).locator(".ic-picture img").waitFor();

  const beforeKick = memberAuth();
  await member.page.clock.pauseAt(await member.page.evaluate(() => Date.now() + 1000));
  try {
    await moderate("kicks");
    await member.page.getByText("You were kicked from this server", {exact: true}).waitFor();
    await clean(member, true);
  } finally {
    await member.page.clock.resume();
  }
  await refused(beforeKick, 401, "The kicked member's previous session must not distinguish files");
  await inactive("bob");
  await refused(undefined, 401, "Signing in after a kick without rejoining must not restore attachment access");
  await verifyBytes(adminAuth, 0);
  await button(member.page, "Check again").click();
  await approveSignIn(memberSignIn);
  await joinIfOffered(member, "bob");
  await member.openRoom(room);
  await member.row(post).locator(".ic-picture img").waitFor();
  const beforeDelete = memberAuth();
  await live([first, second], () => stored.remove(sent.id), isMessage, history, () => Promise.all([clean(admin), clean(member)]));
  assert.deepEqual((await stored.history()).map(row => [row.id, row.content]), [[seed.id, anchor]], "Deleting the message must leave only the anchor");
  await refused(beforeDelete, 403, "The active member's previous session must not retrieve a deleted file");
  const deleted = await fresh();
  await refused(deleted.auth, 403, "A fresh session must not retrieve a deleted file");
  deleted.close();
  await refused(adminAuth, 403, "Deletion must also close the file for the site owner");
}
