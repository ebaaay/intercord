import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as waitForRetry} from "node:timers/promises";
import {isDeepStrictEqual} from "node:util";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {startMemberOperator} from "./operator.mjs";
import {memberPageState} from "./screen-cleanup.mjs";
import {approveSignIn, signIn} from "./sign-in.mjs";

export const operator = startMemberOperator;
export const title = "Forum lifecycle and restart in two signed-in Vesktop profiles";
export const limit = 240_000;

const base = "/v1/communities/" + acceptanceTarget.id;
const forum = "forum-fixture", guidelines = "Describe the issue and include a concrete example.";
const required = "Fixture required", optional = "Fixture optional";
const button = (scope, name) => scope.getByRole("button", {name, exact: true});
const tag = (scope, name) => scope.getByRole("checkbox", {name, exact: true});
const post = (title, tags = [required]) => ({title, content: title + " starter content", tags});
const first = post("Fixture troubleshooting");
const last = post("Fixture reference", [required, optional]);
const privateMember = post("Fixture member-only thread");
const privateOwner = post("Fixture moderator-only thread", [required, optional]);
const replies = ["Fixture reply by the member", "Fixture reply by the owner"];
const listTitles = page => page.threads.map(({thread}) => thread.title);
const forumControls = ".ic-forum, .ic-forum-thread, .ic-forum-message, .ic-forum-composer, .ic-forum-toolbar, " +
  "[aria-label='Filter by tag'], [aria-label='Sort threads'], [aria-label='Thread visibility'], [aria-label='Thread view'], " +
  "[aria-label='Reply to thread'], [aria-label='New thread title'], [aria-label='Starter message']";

function screen(desktop, host, actor) {
  const {client, bridge: {via}} = desktop, {page} = client;
  const signInArgs = {...desktop, operator: host, actor};
  const request = (after, path, status = 200) => host.received.slice(after).findLast(row =>
    row.via === via && row.method === "GET" && row.path.split("?")[0] === base + path && row.status === status);
  const wait = (read, expected, label, timeout) => client.eventually(read, expected, label, timeout);
  const region = page.getByRole("region", {name: forum + " (forum)", exact: true});
  const rows = region.locator(".ic-forum-thread");
  const detail = title => page.getByRole("region", {name: title + " (thread)", exact: true});
  const selector = name => page.getByRole("combobox", {name, exact: true});
  const select = (name, value) => selector(name).selectOption(value).catch(() => {
    throw new Error(`The forum must offer ${name} option ${value}`);
  });
  return {page, client, via, signInArgs, wait, request, region, rows, detail, select, selector,
    auth() {
      const value = request(0, "/directory")?.headers.authorization;
      assert.ok(value?.startsWith("Bearer "), "The Vesktop profile must have a member bearer");
      return value;
    },
    async forum() {
      await client.room(forum).click();
      await region.getByText(guidelines, {exact: true}).waitFor();
    },
    async list(titles) {
      await region.getByRole("list", {name: "Threads", exact: true}).waitFor({state: "attached"});
      await wait(async () => (await rows.locator(".ic-forum-title").allTextContents()).map(name => name.replace(/^📌 /u, "")),
        titles, "The forum must show the entire ordered list", 35_000);
    },
    async open(post) {
      await rows.filter({hasText: post.title}).click();
      await detail(post.title).getByRole("heading", {name: post.title, exact: true}).waitFor();
    },
    async messages(post, contents, flags = []) {
      const view = detail(post.title);
      await wait(() => view.locator(".ic-forum-message p").allTextContents(), [post.content, ...contents],
        "The thread must show the entire ordered transcript", 35_000);
      assert.deepEqual(await view.locator(".ic-forum-tag").allTextContents(), post.tags, "The thread must show its tags");
      await wait(() => view.locator(".ic-forum-flag").allTextContents(), flags, "The thread must show its current flags", 35_000);
    },
    back: () => button(page, "Back to threads").click(),
    async reconnect() {
      const socket = () => host.desktopSockets(via).find(wire => wire.readyState === wire.OPEN);
      const after = host.events.length, previous = socket();
      assert.ok(previous, "The signed-in profile needs a live socket");
      previous.terminate();
      await wait(() => !!socket() && socket() !== previous &&
        host.events.slice(after).some(event => event.via === via && event.op === "ready"), true, "Vesktop must reconnect");
    },
    async absent(absent, label, clearControls = false) {
      const state = await memberPageState(page, {absent, extra: [forumControls], permitted: [".ic-channel:not([id$='" + forum + "'])", ".ic-members", ".ic-message", ".ic-composer",
        "[contenteditable=true]", "[role=textbox]:not([aria-label='Starter message'], [aria-label='Reply to thread'])"]});
      assert.equal(state.hasData, false, label);
      if (clearControls) assert.equal(state.controls, 0, "Losing the forum must remove all its controls");
    }
  };
}

async function settings(owner) {
  await owner.client.pin().click({button: "right"});
  await owner.client.choose("Server Settings");
  const dialog = owner.page.getByRole("dialog").filter({hasText: "Server settings"});
  await button(dialog, "Channels").click();
  return dialog;
}

async function postFields(view, fixture, isPrivate = false) {
  await view.region.getByRole("textbox", {name: "New thread title"}).fill(fixture.title);
  await view.region.getByRole("textbox", {name: "Starter message"}).fill(fixture.content);
  for (const name of fixture.tags) await tag(view.region, name + (name === required ? " (required)" : "")).check();
  if (isPrivate) await tag(view.region, "Private thread (only you and moderators)").check();
}

export async function run(options) {
  try {
    await verifyForum(options);
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    const location = /member-forum\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Timed out during the forum scenario${location ? ` at line ${location}` : ""}`, {cause: error});
  }
}

async function verifyForum({operators: [host], openSecond, ...primary}) {
  const owner = screen(primary, host, "alice");
  const member = screen(await openSecond(), host, "bob");
  await signIn(owner.signInArgs);
  await signIn(member.signInArgs);
  console.log("member-forum: configuring the forum in Server Settings");
  const dialog = await settings(owner);
  await button(dialog, "Create channel or category").click();
  await dialog.getByRole("combobox", {name: /^Type/}).selectOption("forum").catch(() => {
    throw new Error("Channel creation must offer the Forum type");
  });
  await dialog.getByLabel("Name", {exact: true}).fill(forum);
  await dialog.getByLabel("Post guidelines", {exact: true}).fill(guidelines);
  await dialog.getByLabel("Name of tag 1", {exact: true}).fill(required);
  await tag(dialog, "Every post needs it").check();
  await button(dialog, "Add tag").click();
  await dialog.getByLabel("Name of tag 2", {exact: true}).fill(optional);
  await button(dialog, "Create channel").click();
  await button(dialog, "Edit " + forum + ", Forum").waitFor();
  await owner.page.keyboard.press("Escape");
  await dialog.waitFor({state: "hidden"});
  const directory = host.rememberDirectory(await host.owner.directory());
  const channel = directory.channels.find(row => row.name === forum);
  assert.ok(channel?.type === "forum" && channel.forum.guidelines === guidelines, "The host must save the forum guidelines");
  assert.deepEqual(channel.forum.tags.map(({name, required}) => [name, required]), [[required, true], [optional, false]]);
  const [requiredId, optionalId] = channel.forum.tags.map(({id}) => id);
  const listPath = "/forums/" + channel.id + "/threads";
  const direct = (authorization, path, method = "GET", body) => host.request("forum check", base + path,
    {method, headers: {authorization, "content-type": "application/json"}, body: body && JSON.stringify(body)});
  async function read(view, path, status = 200) {
    const response = await direct(view.auth(), path);
    assert.ok(response.status === status, "The host must return " + status + " for the forum read");
    return response.json();
  }
  const pathOf = thread => "/threads/" + thread.id;
  const counts = () => host.forumCounts();
  async function refuses(view, status, path, method, body, label) {
    const before = await counts();
    const answer = await direct(view.auth(), path, method, {nonce: randomUUID(), ...body});
    await answer.body?.cancel();
    assert.equal(answer.status, status, label);
    assert.deepEqual(await counts(), before, label + " must leave no stored rows or receipts");
  }
  async function submit(scope, name, accepted) {
    const send = button(scope, name);
    const retry = scope.getByText("You can send again.", {exact: true});
    await send.click();
    await accepted.or(retry).waitFor();
    if (await retry.isVisible()) await send.click();
    await accepted.waitFor();
  }
  async function create(view, fixture, isPrivate = false) {
    host.rememberForumData(fixture.title, fixture.content);
    await postFields(view, fixture, isPrivate);
    await submit(view.region, "Create post", view.detail(fixture.title).getByRole("heading"));
    await view.messages(fixture, [], isPrivate ? ["Private"] : []);
  }
  async function reply(view, fixture, content) {
    const detail = view.detail(fixture.title);
    await detail.getByRole("textbox", {name: "Reply to thread"}).fill(content);
    await submit(detail, "Reply", detail.getByText(content, {exact: true}));
  }
  const assertList = async (view, titles, query = "") => {
    const result = await read(view, listPath + query);
    assert.deepEqual(listTitles(result), titles, "The host must return the entire ordered list");
    return result;
  };

  console.log("member-forum: validating posts and replies in both profiles");
  await Promise.all([owner.forum(), member.forum()]);
  await Promise.all([owner.list([]), member.list([])]);
  const invalid = post("Fixture post refused without tags", []);
  host.rememberForumData(invalid.title, invalid.content);
  await postFields(member, invalid);
  const before = host.received.length, empty = await counts();
  await button(member.region, "Create post").click();
  await member.region.getByRole("alert").filter({hasText: "Select every required tag."}).waitFor();
  assert.ok(!host.received.slice(before).some(row => row.via === member.via && row.method === "POST" &&
    row.path === base + listPath), "The missing tag must stop submission before any host write");
  assert.deepEqual(await counts(), empty);
  await refuses(member, 422, listPath, "POST", invalid, "The host must require the tag");
  await assertList(member, []);
  await create(member, first);
  // Forum writes have no socket notice. The other visible window takes the idle read.
  await owner.list([first.title]);
  const {threads: [{thread, starter}]} = await assertList(owner, [first.title]);
  host.rememberForumData(thread.id, starter.id, guidelines, required, optional, requiredId, optionalId);
  assert.deepEqual([thread.tags, starter.content, thread.starterId], [[requiredId], first.content, starter.id]);
  await owner.open(first);
  await owner.messages(first, []);
  await reply(member, first, replies[0]);
  await owner.messages(first, replies.slice(0, 1));
  await reply(owner, first, replies[1]);
  await member.messages(first, replies);
  await Promise.all([owner.back(), member.back()]);

  console.log("member-forum: verifying filter, order and pagination");
  const fillers = Array.from({length: 19}, (_, index) => post("Fixture page post " + (index + 1)));
  for (const entry of fillers) {
    host.rememberForumData(entry.title, entry.content);
    const body = {...entry, tags: [requiredId], nonce: randomUUID()};
    for (;;) {
      const response = await direct(member.auth(), listPath, "POST", body);
      if (response.status !== 429) {
        await response.body?.cancel();
        assert.equal(response.status, 200, "The signed-in member must create each pagination fixture");
        break;
      }
      const {retryAfterMs} = await response.json();
      assert.ok(Number.isInteger(retryAfterMs) && retryAfterMs > 0, "A limited write must say when to retry");
      await waitForRetry(retryAfterMs);
    }
  }
  await create(owner, last);
  await owner.back();
  const newest = [last.title, ...fillers.map(row => row.title).reverse(), first.title];
  const more = button(member.region, "Load more threads");
  await member.list(newest.slice(0, 20));
  const pageOne = await assertList(member, newest.slice(0, 20));
  assert.ok(pageOne.nextCursor, "The host must give the first page a cursor");
  const pageTwo = await assertList(member, newest.slice(20), "?cursor=" + encodeURIComponent(pageOne.nextCursor));
  assert.equal(pageTwo.nextCursor, null);
  await more.click();
  await member.list(newest);
  await more.waitFor({state: "hidden"});
  await member.select("Filter by tag", optionalId);
  await member.list([last.title]);
  assert.equal((await assertList(member, [last.title], "?tag=" + optionalId)).nextCursor, null);
  await member.select("Filter by tag", "");
  await owner.list(newest.slice(0, 20));
  const followUp = "Fixture later activity";
  await button(owner.region, "Load more threads").click();
  await owner.list(newest);
  await owner.open(first);
  await reply(owner, first, followUp);
  await owner.back();
  const latest = [first.title, ...newest.slice(0, -1)];
  await owner.list(latest.slice(0, 20));
  await assertList(owner, latest.slice(0, 20));
  await owner.select("Sort threads", "created");
  await owner.list(newest.slice(0, 20));
  await assertList(owner, newest.slice(0, 20), "?sort=created");
  await owner.select("Sort threads", "latest");
  await owner.list(latest.slice(0, 20));

  console.log("member-forum: verifying pin, lock and archive");
  await member.list(latest.slice(0, 20));
  await Promise.all([member.open(first), owner.open(first)]);
  const transcript = [...replies, followUp];
  await member.messages(first, transcript);
  assert.equal(await member.detail(first.title).locator(".ic-forum-actions").count(), 0);
  for (const flag of ["pinned", "locked", "archived"]) {
    await refuses(member, 403, pathOf(thread), "PATCH", {[flag]: true}, "The host must reserve " + flag + " for moderators");
  }
  const state = await read(owner, pathOf(thread));
  assert.deepEqual([state.thread.pinned, state.thread.locked, state.thread.archived], [false, false, false]);
  const ownerThread = owner.detail(first.title);
  await button(ownerThread, "Pin").click();
  await owner.messages(first, transcript, ["Pinned"]);
  await button(ownerThread, "Lock").click();
  await Promise.all([owner.messages(first, transcript, ["Pinned", "Locked"]), member.messages(first, transcript, ["Pinned", "Locked"])]);
  for (const view of [member, owner]) {
    assert.equal(await view.detail(first.title).getByRole("textbox", {name: "Reply to thread"}).count(), 0, "A locked thread must remove the reply box");
    await refuses(view, 403, pathOf(thread) + "/messages", "POST", {content: "Fixture denied locked reply"}, "The host must refuse a fresh locked reply");
  }
  assert.deepEqual((await read(owner, pathOf(thread))).messages, state.messages);
  await Promise.all([owner.back(), member.back()]);
  await owner.list(latest.slice(0, 20));
  await owner.select("Sort threads", "created");
  await owner.region.getByRole("img", {name: "Pinned", exact: true}).waitFor();
  await owner.list(latest.slice(0, 20));
  await assertList(owner, latest.slice(0, 20), "?sort=created");
  await owner.select("Sort threads", "latest");
  await owner.list(latest.slice(0, 20));
  await owner.open(last);
  await button(owner.detail(last.title), "Archive").click();
  await owner.messages(last, [], ["Archived"]);
  await owner.back();
  const active = latest.filter(name => name !== last.title);
  await owner.list(active);
  await member.list(active);
  await owner.select("Thread view", "archived");
  await owner.list([last.title]);
  await assertList(owner, [last.title], "?archived=true");
  await read(member, listPath + "?archived=true", 403);
  assert.equal(await member.selector("Thread view").count(), 0);
  await owner.select("Thread view", "open");
  await owner.list(active);

  console.log("member-forum: checking private threads across both profiles");
  await create(member, privateMember, true);
  await member.back();
  const privatePath = "visibility=private";
  async function capture(path) {
    const response = await direct(member.auth(), path);
    const raw = await response.text();
    // The server clock is the only variable header on these reads.
    const headers = [...response.headers].map(([name, value]) =>
      [name, name === "date" && new Date(value).toUTCString() === value ? "<HTTP date>" : value]);
    return {status: response.status, headers, raw};
  }
  const queries = ["", "tag=" + optionalId, "tag=" + requiredId, privatePath,
    privatePath + "&tag=" + optionalId, privatePath + "&tag=" + requiredId];
  const visibleTitles = [active, [], active, [privateMember.title], [], [privateMember.title]];
  async function visiblePages(expected) {
    const snapshots = [];
    for (const [index, query] of queries.entries()) {
      const pages = [], titles = [];
      let cursor = null;
      do {
        const params = new URLSearchParams(query);
        params.set("limit", params.has("visibility") ? "1" : "12");
        if (cursor) params.set("cursor", cursor);
        const answer = await capture(listPath + "?" + params);
        if (expected) assert.ok(isDeepStrictEqual(answer, expected[index][pages.length]),
          "The member's full forum list response must exclude the hidden private thread");
        assert.equal(answer.status, 200, "The member must be able to list visible forum posts");
        const page = JSON.parse(answer.raw);
        assert.deepEqual(Object.keys(page).sort(), ["nextCursor", "threads"]);
        titles.push(...listTitles(page));
        pages.push(answer);
        cursor = page.nextCursor;
        assert.ok(pages.length <= 2, "The forum fixture must fit within two pages");
      } while (cursor);
      snapshots.push(pages);
      assert.deepEqual(titles, visibleTitles[index], "The member must receive every permitted row in order");
    }
    return snapshots;
  }
  const visible = await visiblePages();
  const missingPath = "/threads/thread-999999999";
  const missing = await capture(missingPath);
  assert.equal(missing.status, 404, "The comparison thread must never have existed");
  assert.deepEqual(JSON.parse(missing.raw), {error: "Not Found"});
  await create(owner, privateOwner, true);
  await owner.back();
  async function privacy() {
    await owner.list([privateOwner.title, privateMember.title]);
    await member.list([privateMember.title]);
    await member.absent([privateOwner.title, privateOwner.content], "The other member must have no private title or starter on its page");
    await visiblePages(visible);
    const moderator = await assertList(owner, [privateOwner.title, privateMember.title], "?" + privatePath);
    const [own, other] = moderator.threads.map(({thread}) => pathOf(thread));
    const hidden = await capture(own);
    assert.ok(isDeepStrictEqual(await capture(missingPath), missing) && isDeepStrictEqual(hidden, missing),
      "The hidden private thread response must match a never-created thread");
    for (const who of [owner, member]) {
      await who.open(privateMember);
      await who.messages(privateMember, [], ["Private"]);
      await who.back();
    }
    await owner.open(privateOwner);
    await owner.messages(privateOwner, [], ["Private"]);
    await owner.back();
    return [await read(owner, own), await read(owner, other), await read(member, other)];
  }
  const evidence = await privacy();
  async function publicState() {
    const saved = [];
    for (const view of [owner, member]) {
      await view.select("Thread visibility", "public");
      await view.list(active);
      await view.open(first);
      await view.messages(first, transcript, ["Pinned", "Locked"]);
      await view.back();
      saved.push(await assertList(view, active), await read(view, pathOf(thread)));
    }
    await owner.select("Thread view", "archived");
    await owner.list([last.title]);
    await owner.open(last);
    await owner.messages(last, [], ["Archived"]);
    const archive = await assertList(owner, [last.title], "?archived=true");
    return [...saved, archive, await read(owner, pathOf(archive.threads[0].thread))];
  }
  const saved = await publicState();
  const previousBearers = [owner.auth(), member.auth()];
  const restartRequests = host.received.length;
  console.log("member-forum: restarting the gateway, worker and database");
  await host.restart();
  for (const [index, view] of [owner, member].entries()) {
    const ended = await direct(previousBearers[index], "/directory");
    await ended.body?.cancel();
    assert.equal(ended.status, 401, "The restarted host must expire the previous session");
    await button(view.page, "Check again").click();
    await approveSignIn(view.signInArgs);
    await view.client.room("general").waitFor();
    assert.ok(view.auth() !== previousBearers[index], "The same member must return with a new session");
    await view.forum();
    await view.select("Thread visibility", "private");
  }
  assert.ok(!host.received.slice(restartRequests).some(row => row.path === base + "/membership/join"),
    "Returning members must not need to join again");
  assert.deepEqual(await privacy(), evidence, "Restart must retain private threads and their access");
  assert.deepEqual(await publicState(), saved, "Restart must retain forum rows, transcripts, tags and lifecycle flags");

  await member.list(active);
  await member.open(first);
  await member.messages(first, transcript, ["Pinned", "Locked"]);
  console.log("member-forum: removing the member forum permission");
  const permissions = await settings(owner);
  await button(permissions, "Edit " + forum + ", Forum").click();
  await button(permissions, "Permissions").click();
  await permissions.getByRole("group", {name: "View Channels", exact: true}).getByRole("radio", {name: "Deny", exact: true}).check();
  await button(permissions, "Save changes").click();
  // A new connection starts the native idle deadline again. Keep the renderer
  // paused and finish well before that deadline, even if polling would find the change.
  await member.client.setHidden(false);
  await member.reconnect();
  await member.page.clock.install();
  await member.page.clock.pauseAt(await member.page.evaluate(() => Date.now() + 1000));
  try {
    await member.page.clock.runFor(2000);
    const auth = member.auth();
    const forumRead = row => row.headers.authorization === auth && row.method === "GET" &&
      [base + listPath, base + pathOf(thread)].some(path => path === row.path.split("?")[0]);
    await member.wait(() => host.received.filter(forumRead).every(row => row.answered !== undefined), true,
      "The member's earlier forum reads must finish");
    const after = host.events.length, before = host.received.length, started = Date.now();
    await button(permissions, "Hide it anyway").click();
    const applied = () => host.received.slice(before).find(row => row.via === owner.via && row.method === "PATCH" &&
      row.path === base + "/channel-permissions/" + channel.id && row.status === 200);
    await member.wait(() => !!applied(), true, "The channel permission change must succeed");
    const notice = () => host.events.slice(after).find(event => event.via === member.via && event.op === "event" && event.kind === "update");
    await member.wait(() => !!notice(), true, "The forum permission change must send a live catalog notice");
    const fresh = await read(member, "/directory?roleIds=true&threadRights=true");
    assert.ok(fresh.digests && fresh.head?.channels.every(({id}) => id !== channel.id),
      "The host directory must omit the revoked forum");
    const directories = () => host.received.filter(row => row.via === member.via &&
      row.path.split("?")[0] === base + "/directory" && row.answered > notice().sequence);
    await member.wait(async () => {
      // The proxy can record the notice before the Vesktop IPC delivers it to the renderer.
      await member.page.clock.runFor(100);
      // A refused forum read can clear the view before the delayed directory read runs.
      return directories().some(row => row.directoryDigests?.slice(0, 16) === fresh.digests.slice(0, 16)) ||
        host.received.some(row => row.via === member.via && forumRead(row) && row.answered > notice().sequence && row.status === 403);
    }, true, "A browser answer after the live notice must omit or refuse the hidden forum", 3500);
    await member.wait(() => member.page.locator(forumControls).count(), 0, "The live update must remove the forum with the page clock paused");
    await member.absent([forum, channel.id, guidelines, required, optional, ...newest, ...newest.map(name => name + " starter content"),
      ...transcript, privateMember.title, privateMember.content, privateOwner.title, privateOwner.content],
    "Forum revocation must clear its text and attributes across the page", true);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, "The forum must disappear within five seconds of saving");
    console.log(`member-forum: the live notice cleared the forum in ${elapsed} ms with renderer timers paused`);
    await member.client.room("general").waitFor();
    await read(member, listPath, 403);
    await read(member, pathOf(thread), 404);
    await member.wait(() => host.received.filter(forumRead).every(row => row.answered !== undefined), true,
      "The member's later forum reads must finish");
    assert.ok(host.received.filter(forumRead).filter(row => row.answered > applied().answered)
      .every(row => row.status === (row.path.startsWith(base + listPath) ? 403 : 404)), "Every forum read answered after the permission change must be refused");
  } finally {
    await member.page.clock.resume();
  }
}
