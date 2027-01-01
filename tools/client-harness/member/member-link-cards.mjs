import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {site} from "./linked-site.mjs";
import {colorOf, photo} from "./member-icon.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "Two signed-in members see the card of a link, which only the host has fetched";
export const limit = 300_000;
// Vesktop has a network of its own, where every request that is not for the community is recorded and fails the run.
export const operator = (host, options) => startMemberOperator(host, {...options, pictures: true, links: {picture: photo("green", 480, 480).buffer}});

const base = "/v1/communities/" + acceptanceTarget.id, room = "arcade-fixture";

export async function run({operators: [host], openSecond, ...first}) {
  const {linked} = host, channel = host.second, messages = `/channels/${channel}/messages`;
  const [one, two] = ["/first", "/second"].map(path => linked.address(path));
  const {"/first": firstPage, "/second": secondPage} = linked.pages;
  host.rememberForumData(firstPage.description, secondPage.title, secondPage.description);

  // Without the operator's setting nobody is asked, and no card comes.
  await host.post(channel, "Before previews: " + one);
  await delay(3000);
  assert.deepEqual([linked.asked(), linked.visits()], [[], []], "A host without the setting must contact no linked site");
  const metadata = async () => (await (await host.request("check", base)).json()).linkPreviews;
  assert.equal(await metadata(), undefined, "A host without the setting must not offer link previews");
  await linked.turnOn();
  await host.restart();
  assert.deepEqual(await metadata(), {version: 1}, "The host must offer link previews after the operator turned them on");

  await signIn({...first, operator: host, actor: "alice"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "bob"});
  const views = [first, second].map(({client, bridge}) => {
    const foreign = [];
    client.page.on("request", request => { if (request.url().includes(site)) foreign.push(request.url()); });
    return {client, page: client.page, foreign, via: bridge.via, cards: client.page.locator(".ic-link-card"), picture: client.page.locator(".ic-link-picture img"),
      auth: () => host.received.findLast(row => row.via === bridge.via && row.path.split("?")[0] === base + "/directory" &&
        [200, 304].includes(row.status))?.headers.authorization};
  });
  const [owner, member] = views;
  for (const {client} of views) await client.openRoom(room);
  for (const {client, via} of views) {
    await client.eventually(() => host.events.some(event => event.via === via && event.op === "watching" && event.channel === channel), true, via + " must be connected", 30_000);
  }
  const ask = (view, path, method = "GET", body) => host.request("link card assertion", base + path, {method,
    headers: {authorization: view.auth(), ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)});
  const status = async response => { await response.body?.cancel(); return response.status; };
  const shown = view => view.cards.evaluateAll(cards => cards.map(card => [".ic-link-site", ".ic-link-title", ".ic-link-text"]
    .map(part => card.querySelector(part)?.textContent ?? null)));
  const words = ({title, description, site: name = null}) => [name, title, description];
  const everyone = (read, expected, label) => Promise.all(views.map(view => view.client.eventually(() => read(view), expected, label)));

  const page = async view => (await (await ask(view, messages + "?with=embeds")).json()).messages.at(-1);

  // Bob posts, and both see the same card and picture.
  await member.client.write("Read this: " + one);
  await member.client.eventually(() => linked.asked(), [one], "The host must have the link fetched");
  await member.client.eventually(() => linked.visits().map(({visit}) => visit), ["/first", "/picture.png"], "The fetcher must reach the site");
  await member.client.eventually(async () => (await page(member)).embeds?.length, 1, "The host must keep the card");
  await everyone(shown, [words(firstPage)], "Both members must see the card of the first link");
  await everyone(view => colorOf(view.picture), "green", "Both members must see the site's picture");
  const sources = await Promise.all(views.map(view => view.picture.evaluate(image => [image.src.slice(0, 5), image.naturalWidth, image.naturalHeight])));
  assert.deepEqual(sources, [["data:", 128, 128], ["data:", 128, 128]], "The picture must be the host's small copy");
  for (const view of views) assert.equal(await view.cards.locator("a").getAttribute("href"), one, "The title must lead to the site");
  await owner.page.screenshot({path: join(results, "member-link-cards.png")});
  assert.deepEqual(linked.asked(), [one], "The host must ask for the link once, however many read it");
  assert.deepEqual(linked.visits().map(({visit}) => visit), ["/first", "/picture.png"], "The site must see one visit to the page and one to its picture");
  assert.ok(linked.visits().every(({headers}) => !headers.includes("cookie") && !headers.includes("referer")), "The site must learn nothing about who reads it");

  const posted = await page(owner);
  const {hash} = posted.embeds[0].thumbnail, picture = `/card-pictures/${channel}/${posted.id}/${hash}`;
  assert.equal(await status(await ask(member, picture)), 200, "A reader must get the picture");
  assert.equal(await status(await host.request("link card assertion", base + picture, {})), 401, "A stranger must not get the picture");

  // An edit replaces the card.
  const edit = content => ask(member, `${messages}/${posted.id}`, "PATCH", {content, nonce: randomUUID()});
  assert.equal(await status(await edit("Rather this: " + two)), 200);
  await everyone(shown, [words(secondPage)], "An edit must replace the card on both screens");
  await everyone(view => view.picture.count(), 0, "The picture of the old card must be gone");
  assert.equal(await status(await ask(owner, picture)), 404, "The picture of the old card must be closed");
  assert.equal(await status(await edit(`Hidden: <${two}>`)), 200);
  await everyone(shown, [], "A link in angle brackets must have no card");
  assert.equal(await status(await edit("Again: " + one)), 200);
  await everyone(shown, [words(firstPage)], "The card must come back with its link");
  assert.deepEqual([linked.asked(), linked.visits().length], [[one, two], 3], "The host must keep the answer for a link that it has just fetched");

  // Bob loses the channel, and with it the card and its picture.
  const before = member.auth();
  assert.equal(await status(await ask(member, messages + "?with=embeds")), 200);
  await host.deny(channel, "0", "1024");
  await member.client.eventually(() => member.cards.count(), 0, "The card must leave the screen of who lost the channel");
  assert.ok(!(await member.page.content()).includes(firstPage.description), "No text of the card may stay on the page");
  for (const path of [messages + "?with=embeds", picture]) {
    const refused = await host.request("link card assertion", base + path, {headers: {authorization: before}});
    assert.equal(await status(refused), 403, "The card and its picture must be refused without the channel");
  }
  assert.equal(await status(await ask(owner, picture)), 200, "Whoever keeps the channel must keep the picture");
  assert.deepEqual(await shown(owner), [words(firstPage)]);
  await host.deny(channel, "1024", "0");
  await member.client.room(room).waitFor();
  await member.client.openRoom(room);
  await member.client.eventually(() => shown(member), [words(firstPage)], "The card must return with the channel");

  // A message can have a card and a sticker. Discord has the card first.
  host.rememberForumData("Waving cat");
  const {memberDiscordApi} = await (await host.request("link card assertion", base)).json();
  const form = new FormData();
  for (const [name, value] of Object.entries({name: "Waving cat", tags: "cat", description: ""})) form.append(name, value);
  form.append("file", new Blob([photo("blue", 320, 320).buffer], {type: "image/png"}), "cat.png");
  const upload = new Response(form);
  const added = await host.request("link card assertion", `/api/v10/guilds/${memberDiscordApi.guildId}/stickers`, {method: "POST",
    headers: {authorization: owner.auth(), "content-type": upload.headers.get("content-type")}, body: Buffer.from(await upload.arrayBuffer())});
  assert.equal(added.status, 201);
  const {id: sticker} = await added.json();
  const both = await (await ask(member, messages, "POST", {content: "With a cat: " + one, nonce: randomUUID(), stickers: [sticker]})).json();
  const order = view => view.page.locator(".ic-history li").last().evaluate(row => [...row.querySelectorAll(".ic-message, .ic-link-card, .ic-message-stickers")]
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(part => part.className.split(" ")[0]));
  await everyone(view => view.cards.count(), 2, "The card of the message with the sticker must come");
  await everyone(view => colorOf(view.page.locator(".ic-history .ic-message-stickers img")), "blue", "The sticker must be on both screens");
  for (const view of views) assert.deepEqual(await order(view), ["ic-message", "ic-link-card", "ic-message-stickers"]);
  await owner.page.screenshot({path: join(results, "member-link-cards-sticker.png")});
  assert.equal(await status(await ask(member, `${messages}/${both.id}`, "DELETE", {nonce: randomUUID()})), 204);
  await everyone(view => view.cards.count(), 1, "Only the other card must stay");

  // A deletion removes it.
  assert.equal(await status(await ask(member, `${messages}/${posted.id}`, "DELETE", {nonce: randomUUID()})), 204);
  await everyone(view => view.cards.count(), 0, "A deletion must remove the card on both screens");
  assert.equal(await status(await ask(owner, picture)), 404, "A deletion must close the picture");

  assert.deepEqual(views.map(({foreign}) => foreign), [[], []], "No client may contact the linked site");
}
