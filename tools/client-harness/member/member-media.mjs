import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {classify} from "../lib/network.mjs";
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
const see = (locator, label, options) => locator.waitFor(options).catch(() => { throw new Error(label); });
const route = row => row.path.split("?")[0];
const file = (name, buffer, mimeType = "text/plain") => ({name, buffer, mimeType});
const png = file("fixture-media-pixel.png", Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64"), "image/png");
// Two frames of one pixel each, on a canvas that is large enough to point at.
const animation = file("fixture-media-animation.gif", Buffer.concat([
  Buffer.from("GIF89a"), Buffer.from("c800c800800000ff00000000ff", "hex"),
  Buffer.from("21ff0b", "hex"), Buffer.from("NETSCAPE2.0"), Buffer.from("0301000000", "hex"),
  ...["44", "4c"].map(pixel => Buffer.from(`21f904000a0000002c0000000001000100000202${pixel}0100`, "hex")), Buffer.from(";")
]), "image/gif");
const maxBytes = 1_048_576;
const note = file("fixture-media-note.txt", Buffer.alloc(maxBytes, "Attachment bytes, not the message text.\n"));
const large = file("fixture-media-oversize.txt", Buffer.alloc(maxBytes + 1, 65));
const queued = [1, 2, 3].map(number => file(`fixture-media-count-${number}.txt`, Buffer.from(`Count sample ${number}`)));

export async function run({operators: [host], openSecond, ...first}) {
  const {owner, second: channel} = host;
  const messages = `/channels/${channel}/messages`, attachments = "/attachments";
  const history = row => row.method === "GET" && route(row) === base + messages;
  const get = id => attachments + "/" + id;
  const sendRequest = host.request;
  host.request = async (...args) => {
    const reply = sendRequest(...args), row = host.received.at(-1), response = await reply;
    if (history(row) && response.ok) {
      const body = await response.clone().json();
      row.contents = (body.messages ?? body).map(message => message.content);
    }
    if (response.ok && row.method === "GET" && route(row).startsWith(base + attachments + "/")) {
      row.media = (await response.clone().json()).attachment.data;
    }
    return response;
  };
  const stored = host.messages(channel);
  const seed = await stored.post(anchor);
  const second = await openSecond();
  const {client: admin} = first, {client: member} = second;
  const previewSources = new Map();
  for (const {client: {page}} of [first, second]) {
    const urls = await page.evaluateHandle(size => {
      const pending = new Set(), create = URL.createObjectURL, revoke = URL.revokeObjectURL;
      URL.createObjectURL = blob => {
        const url = create.call(URL, blob);
        if (blob.type === "image/png" && blob.size === size) pending.add(url);
        return url;
      };
      URL.revokeObjectURL = url => { pending.delete(url); revoke.call(URL, url); };
      return pending;
    }, png.buffer.length);
    const source = {urls, external: false};
    previewSources.set(page, source);
    page.on("request", request => {
      const address = request.url();
      if (/^https?:/.test(address) && new URL(address).hostname !== host.host &&
        classify(request.method(), address, request.resourceType(), true) === "blocked") source.external = true;
    });
  }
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
  const isMessage = event => event.op === "message" && event.channel === channel;
  const isCatalog = event => event.op === "event" && event.kind === "update";
  const watching = (screen, from = 0) => screen.client.eventually(() => host.events.slice(from).some(event =>
    event.via === screen.bridge.via && event.op === "watching" && event.channel === channel), true, "The live socket must watch the media room");
  async function live(screens, write, kind, read, check, {spread = 0, contents} = {}) {
    const sockets = screens.map(screen => host.desktopSockets(screen.bridge.via).find(socket => socket.readyState === socket.OPEN));
    assert.ok(sockets.every(Boolean), "Live media assertions need established sockets");
    for (const {client: {page}} of screens) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    try {
      await Promise.all(screens.map(async screen => {
        await screen.client.page.clock.runFor(2000);
        await screen.client.eventually(() => screenRequests(screen).filter(read).every(row => row.status !== "no answer"),
          true, "Reads already queued before freezing the clock must settle");
      }));
      const from = host.events.length, before = host.received.length;
      await write();
      await Promise.all(screens.map(async screen => {
        let notice;
        await screen.client.eventually(() => !!(notice = host.events.slice(from).find(event => event.via === screen.bridge.via && kind(event))),
          true, "The host must send a live media invalidation");
        const earlier = screenRequests(screen, before, notice.requests).filter(read);
        if (contents && earlier.length) await screen.client.eventually(() => earlier.every(row => row.contents || ![200, "no answer"].includes(row.status)),
          true, "Earlier history requests must settle");
        const changed = row => contents ? isDeepStrictEqual(row.contents, contents) : row.status === 200;
        assert.ok(!earlier.some(row => !contents || changed(row)), "A read must not expose the change before the live invalidation");
        if (spread) await screen.client.page.clock.runFor(spread);
        await screen.client.eventually(() => screenRequests(screen, notice.requests).some(row => read(row) && changed(row)),
          true, "The live invalidation must cause a successful read with polling paused");
      }));
      await check();
    } finally {
      for (const {client: {page}} of screens) await page.clock.resume();
    }
  }
  const names = [png, note].map(sample => sample.name);
  host.rememberMedia(...names, large.name, ...queued.map(sample => sample.name));
  const mediaRow = client => client.page.locator(".ic-history li[id^='ic-post-']").filter({hasText: post});
  // The host has polls, so the plus button opens a menu.
  const attach = member.page.getByLabel("More message options", {exact: true});
  const send = button(member.page, "Send with attachments");
  const selected = () => member.page.getByRole("list", {name: "Selected attachments"}).locator("bdi").allTextContents();
  const complaint = member.page.getByRole("alert").filter({hasText: /Choose up to 2 nonempty files, each no larger than 1 MiB/});
  async function choose(samples) {
    const dialog = member.page.waitForEvent("filechooser");
    dialog.catch(() => {});
    await attach.click();
    await member.page.getByRole("menuitem", {name: "Upload a File", exact: true}).click();
    const picker = await dialog.catch(() => { throw new Error("Upload a File must open the native file picker"); });
    await picker.setFiles(samples);
  }
  async function openRoom(client) {
    await client.openRoom(room).catch(() => { throw new Error("The signed-in client must open the seeded media room"); });
    await client.eventually(() => client.rows.count(), 1, "The media room must start with just its anchor");
  }
  await Promise.all([openRoom(admin), openRoom(member)]);
  await see(attach, "The signed-in member must be offered the plus menu in the media room");
  for (const screen of [first, second]) {
    await watching(screen);
    await screen.client.page.clock.install();
  }
  await member.composer.click();
  await member.page.keyboard.type(post);
  const initial = await host.mediaAudit();
  for (const samples of [[large], queued]) {
    const before = host.received.length;
    await choose(samples);
    await see(complaint, samples.length === 1 ? "The picker must explain the size limit" : "The picker must explain the file-count limit");
    assert.deepEqual(await selected(), [], "The picker must reject the entire invalid selection");
    assert.equal(await member.composer.innerText(), post, "A rejected selection must keep the typed draft");
    assert.ok(!screenRequests(second, before).some(row => row.method === "POST" && [base + attachments, base + messages].includes(route(row))),
      "A rejected selection must not upload or send");
    await unchanged(initial, "A rejected selection must leave MongoDB and the object directory unchanged");
    await choose([note]);
    await button(member.page, "Remove " + note.name).click();
    await see(complaint, "Choosing and removing a valid file must clear the previous picker alert", {state: "hidden"});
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
    // Where uploads are not allowed, the menu may still offer polls. The picker is there only for uploads.
    await member.eventually(() => member.page.locator('.ic-composer input[type="file"]').count(), offered ? 1 : 0, "The attachment action must match current permissions");
    await check();
  }, {spread: 2000});
  async function offers(expected) {
    await attach.click();
    assert.deepEqual(await member.menuItems(), expected, "The plus menu must match current permissions");
    await member.closeMenu();
  }
  await offers(["Upload a File", "Create Poll"]);
  const attachBit = 1 << 15, viewBit = 1 << 10;
  await rights(() => deny(0, attachBit), false, async () => {
    assert.equal(await member.composer.innerText(), post, "Revoking only file uploads must leave the typed draft usable");
    assert.equal(await member.page.locator('input[type="file"]').count(), 0, "No picker may remain without ATTACH_FILES");
  });
  await answer(await upload(note), 403, "The host must deny direct upload without ATTACH_FILES");
  await unchanged(beforeCount, "Revoked upload permission must not allow storage");
  await offers(["Create Poll"]);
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
    const progress = member.page.getByRole("progressbar", {name: /^Upload of fixture-media-/});
    await see(progress, "The file upload must show progress");
    await member.eventually(() => screenRequests(second, started).some(row => route(row) === base + attachments && row.status === 200),
      true, "Upload progress must be visible while a real stored receipt is held");
    assert.equal(await member.page.getByRole("progressbar").count(), 1, "The pending upload must expose its progress");
    await member.eventually(() => progress.evaluate(bar => bar.value > 0 && bar.value <= bar.max),
      true, "The upload bar must advance before the stored receipt is released", 5000);
    assert.ok(!screenRequests(second, started).some(row => route(row) === base + messages && row.method === "POST"),
      "The message must wait for the upload receipts");
    await live([first], () => resolve(), isMessage, history, async () => {
      await admin.eventually(() => admin.rows.count(), 2, "Exactly one new message must appear live");
      await see(mediaRow(admin).getByRole("group", {name: "Attachments"}), "The live post must include its attachment metadata");
      await see(mediaRow(admin).locator(".ic-picture"), "The live post must include its inline picture");
    }, {contents: [anchor, post]});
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
  const page = await answer(await request(adminAuth, messages), 200, "The owner must read attachment history");
  assert.deepEqual(page.messages.map(row => [row.content, row.authorId]), [[anchor, owner.memberId], [post, target.id]],
    "The complete history must show the anchor and exactly one post by the uploader");
  const [original, sent] = page.messages;
  assert.equal(original.id, seed.id, "The anchor must retain its original ID");
  assert.equal(original.attachments?.length ?? 0, 0, "The original message must be unchanged");
  assert.deepEqual(sent.attachments.map(row => [row.id, row.filename]), ids.map((id, index) => [id, names[index]]));
  for (const client of [admin, member]) {
    await client.eventually(() => client.page.locator(".ic-history li[id^='ic-post-']").evaluateAll(rows => rows.map(row => row.id)),
      [seed.id, sent.id].map(id => "ic-post-" + id), "Both screens must show the complete message list in order");
    await client.eventually(() => mediaRow(client).locator(".ic-message-attachments .ic-attachment bdi").allTextContents(),
      names, "Both screens must list the complete set of attachments in order");
  }
  const picture = client => mediaRow(client).locator(".ic-picture img");
  const absent = [post, ...names, ...ids], heldPictures = new Map();
  async function capturePicture(screen) {
    const {client} = screen;
    const image = picture(client);
    await see(image, "The current reader must have the picture before revocation");
    await client.eventually(() => image.evaluate(node => node.src.startsWith("blob:") && node.complete && node.naturalWidth === 1),
      true, "The preview must render a local picture blob");
    const held = await image.evaluateHandle(node => node.cloneNode());
    const {address, bytes} = await held.evaluate(async node => ({
      address: node.src, bytes: Array.from(new Uint8Array(await (await fetch(node.src)).arrayBuffer()))
    }));
    const source = previewSources.get(client.page);
    assert.ok(!source.external, "The preview must not use a foreign host");
    assert.ok(isDeepStrictEqual(await source.urls.evaluate(urls => [...urls]), [address]),
      "The displayed picture must use the original preview blob");
    const response = screenRequests(screen).findLast(row => route(row) === base + get(ids[0]) && row.media);
    assert.ok(response && Buffer.from(bytes).equals(Buffer.from(response.media, "base64")),
      "The rendered picture must contain the bytes returned by the community's host");
    assert.ok(Buffer.from(bytes).equals(png.buffer), "The preview must have the original picture bytes");
    await heldPictures.get(client)?.held.dispose();
    heldPictures.set(client, {held, address});
    absent.push(address);
  }
  await capturePicture(first);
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
    assert.ok((await readFile(join(first.session.downloadDirectory, guid))).equals(note.buffer), "The saved file must match byte for byte");
  } finally {
    await cdp.detach();
  }

  const unknown = "att-" + "0".repeat(64);
  const refused = async (auth, status, label) => {
    const before = await host.mediaAudit();
    const responses = [];
    for (const id of [...ids, unknown]) {
      const response = await request(auth, get(id));
      const headers = [...response.headers].filter(([name]) => name !== "date");
      responses.push({status: response.status, headers, raw: Buffer.from(await response.arrayBuffer())});
    }
    assert.ok(responses.every(response => isDeepStrictEqual(response, responses.at(-1))), "Both files must have the same complete refusal as an unknown ID");
    assert.equal(responses.at(-1).status, status, label);
    await unchanged(before, "A refused retrieval must not change MongoDB or the object directory");
  };
  async function clean(client, kicked = false) {
    await client.eventually(() => memberPageState(client.page, {
      absent, permitted: kicked ? [] : [".ic-channel", ".ic-members", ".ic-message", ".ic-composer", "[contenteditable=true]", "textarea", "[role=textbox]"],
      extra: [".ic-message-attachments", ".ic-picture", '[aria-label^="Open picture "]']
    }), {hasData: false, controls: 0}, "Revocation must remove media data and controls everywhere on the page");
    const {held, address} = heldPictures.get(client);
    await client.eventually(() => held.evaluate((node, address) => node.src === address &&
      fetch(address).then(() => false, () => true), address), true, "The old picture blob must be unreadable even while an element retains it");
    await held.dispose();
    heldPictures.delete(client);
  }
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
  await refused(undefined, 401, "An account without any membership must not distinguish attachment IDs");
  await refused(`Bearer ${randomBytes(32).toString("base64url")}`, 401, "An unknown session must not distinguish attachment IDs");
  await capturePicture(second);
  const beforeView = memberAuth();
  await live([second], () => deny(0, viewBit), isCatalog, directory, () => clean(member), {spread: 2000});
  await refused(beforeView, 403, "The previous member session must lose access to the hidden picture");
  const hidden = await fresh();
  await refused(hidden.auth, 403, "A new member session must not recover hidden media");
  hidden.close();
  await verifyBytes(adminAuth, 0);
  await live([second], () => deny(viewBit, 0), isCatalog, directory,
    () => see(member.room(room), "Restored view permission must make the media room visible again"), {spread: 2000});
  await member.openRoom(room);
  await capturePicture(second);

  const beforeKick = memberAuth();
  const socket = host.desktopSockets(second.bridge.via).find(socket => socket.readyState === socket.OPEN);
  assert.ok(socket, "The affected member must be connected before the kick");
  const ended = once(socket, "close", {signal: AbortSignal.timeout(15_000)});
  ended.catch(() => {});
  await member.page.clock.pauseAt(await member.page.evaluate(() => Date.now() + 1000));
  try {
    const earlierRefusals = new Set(screenRequests(second).filter(row => row.status === 401));
    await moderate("kicks");
    const kicked = host.received.findLast(row => row.method === "POST" && route(row) === base + "/moderation/kicks");
    assert.ok(kicked?.answered, "The host must acknowledge the kick");
    assert.equal((await ended)[0], 1008, "The host must close the member's live connection at the kick");
    await see(member.page.getByText("You were kicked from this server", {exact: true}), "The kicked member must see the removal notice");
    const authenticated = row => row.headers.authorization && route(row).startsWith(base + "/");
    assert.ok(screenRequests(second).some(row => authenticated(row) && row.method === "GET" && row.status === 401 && !earlierRefusals.has(row)),
      "A refused member read must confirm the kick before the notice appears");
    await clean(member, true);
    const oldSession = () => screenRequests(second).filter(row => row.headers.authorization === beforeKick);
    await member.eventually(() => oldSession().every(row => row.answered !== undefined && row.status !== "no answer"), true,
      "Every old-session request must finish before checking the kick");
    assert.ok(oldSession().filter(row => row.answered > kicked.answered).every(row => row.status >= 400),
      "Every old-session request answered after the kick must be refused");
  } finally {
    await member.page.clock.resume();
  }
  await refused(beforeKick, 401, "The kicked member's previous session must not distinguish files");
  await inactive("bob");
  await refused(undefined, 401, "Signing in after a kick without rejoining must not restore attachment access");
  await verifyBytes(adminAuth, 0);
  const rejoinedFrom = host.events.length;
  await button(member.page, "Check again").click();
  await approveSignIn(memberSignIn);
  await joinIfOffered(member, "bob");
  await member.openRoom(room);
  await watching(second, rejoinedFrom);
  await capturePicture(second);
  const beforeDelete = memberAuth();
  await live([first, second], () => stored.remove(sent.id), isMessage, history,
    () => Promise.all([clean(admin), clean(member)]), {contents: [anchor]});
  assert.deepEqual((await stored.history()).map(row => [row.id, row.content]), [[seed.id, anchor]], "Deleting the message must leave only the anchor");
  await refused(beforeDelete, 403, "The active member's previous session must not retrieve a deleted file");
  const deleted = await fresh();
  await refused(deleted.auth, 403, "A fresh session must not retrieve a deleted file");
  deleted.close();
  await refused(adminAuth, 403, "Deletion must also close the file for the site owner");

  host.rememberMedia(animation.name);
  await choose([animation]);
  await member.eventually(selected, [animation.name], "The picker must take an animation");
  await send.click();
  const box = admin.page.locator(".ic-picture"), moving = box.locator("img");
  await see(moving, "The live post must show its animation");
  // What the picture element shows: the file itself, or its first frame with the mark.
  const display = () => box.evaluate(async node => {
    const blob = await (await fetch(node.querySelector("img").src)).blob();
    return [blob.type, blob.size, node.querySelector(".ic-picture-gif")?.textContent ?? ""];
  });
  const shows = async (plays, label) => {
    await admin.eventually(async () => { const [type, , mark] = await display(); return [type, mark]; }, plays ? ["image/gif", ""] : ["image/png", "GIF"], label);
    assert.equal(await moving.evaluate(async node => { await node.decode(); return node.naturalWidth; }), 200, "Both forms must have the size of the file");
  };
  await admin.page.mouse.move(0, 0);
  await admin.page.emulateMedia({reducedMotion: "no-preference"});
  await shows(true, "Discord's setting must play the animation by itself");
  assert.equal((await display())[1], animation.buffer.length, "The animation must be the original file");
  const playing = await moving.getAttribute("src");
  await admin.page.emulateMedia({reducedMotion: "reduce"});
  await shows(false, "Reduced motion must stop the animation at its first frame");
  const still = await moving.getAttribute("src");
  await box.hover();
  await shows(true, "The animation must play under the pointer");
  await admin.page.mouse.move(0, 0);
  await shows(false, "The animation must stop when the pointer leaves");
  const opener = button(admin.page, "Open picture " + animation.name);
  await admin.page.keyboard.press("Shift");
  await opener.focus();
  assert.ok(await opener.evaluate(node => node.matches(":focus-visible")), "The picture must have keyboard focus");
  await shows(true, "The animation must play with keyboard focus");
  await opener.evaluate(node => node.blur());
  await shows(false, "The animation must stop when it loses focus");
  const [{id: animated}] = (await stored.history()).slice(-1);
  await stored.remove(animated);
  await admin.eventually(() => box.count(), 0, "Deleting the message must remove its animation");
  await admin.eventually(() => admin.page.evaluate(urls => Promise.all(urls.map(url => fetch(url).then(() => false, () => true))), [playing, still]),
    [true, true], "Neither the animation nor its first frame may stay in memory");
}
