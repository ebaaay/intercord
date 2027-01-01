/* global window -- evaluated in the page */
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {api, closeSettings, openSettings, sessionOf} from "./audit-log.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Two members agree with the host about everything in a chat after each was cut off, and search keeps a hidden channel secret";
export const limit = 480_000;

const room = "arcade-fixture", wave = "👋", pizza = "🍕";
const secret = "The orchard key hangs behind the crew door";
// A client that was away for a while tries again after up to 30 seconds. What it missed must follow
// at once, not with the next look at the host a minute later.
const RETURN_MS = 45_000, CATCH_UP_MS = 20_000;

// All loaded messages as they are drawn. Discord names the author only in the first row of a group.
const drawRows = page => page.locator(".ic-rows > li").evaluateAll(items => {
  let author;
  const clean = text => text.replace(/[\u200b\ufeff]/g, "").replace(/\s+/g, " ").trim();
  return items.map(item => {
    const own = selector => [...item.querySelectorAll(selector)].find(node => !node.closest(".ic-quote"));
    author = own('[class^="username_"]')?.textContent ?? author;
    const content = own('[id^="message-content-"]'), quote = item.querySelector(".ic-quote"), poll = item.querySelector(".ic-poll");
    const marker = content && [...content.querySelectorAll("*")].find(node => node.textContent.trim() === "(edited)");
    const text = content?.ownerDocument.createRange();
    text?.selectNodeContents(content);
    if (marker) text.setEndBefore(marker);
    return {
      id: item.id.slice("ic-post-".length), author: clean(author ?? ""), text: clean(text?.toString() ?? ""), edited: !!marker, quote: quote && clean(quote.textContent),
      mentioned: !!item.querySelector('[class*="mentioned_"]'), pinned: !!item.querySelector(".ic-pin-mark"),
      reactions: [...item.querySelectorAll('.ic-reactions [role="button"][aria-pressed]')].map(button =>
        [button.querySelector("img")?.dataset.name, Number(button.innerText), button.getAttribute("aria-pressed") === "true"]),
      poll: poll && {
        question: poll.querySelector(".ic-poll-question").textContent, votes: parseInt(poll.querySelector(".ic-poll-bottom .ic-poll-note").textContent),
        ended: /Poll closed/.test(poll.textContent), answers: [...poll.querySelectorAll(".ic-poll-answer")].map(answer => {
          const votes = answer.querySelector(".ic-poll-votes");
          return [answer.querySelector(".ic-poll-text").textContent, votes && parseInt(votes.textContent),
            /You voted for this answer/.test(answer.textContent), answer.classList.contains("ic-poll-winner")];
        })
      }
    };
  });
});

export async function run({operators: [host], openSecond, ...first}) {
  const channel = host.second;
  const change = async action => assert.equal((await host.owner.change(action)).state, "saved", "The fixture must be set up");
  // Members may not pin in a new community.
  await change({action: "permissions", id: channel, changes: [{type: "role", id: "everyone", from: {allow: "0", deny: "0"}, to: {allow: String(1n << 51n), deny: "0"}}]});
  await host.post("general", "The fixture owner opens the arcade");
  // Another device of each member. It writes what was there before, and reads on while the window is away.
  const phones = {alice: host.owner, bob: await host.openMember("bob")};
  const write = async (who, content) => {
    for (;;) {
      const answer = await host.messages(channel, phones[who]).post(content);
      if (!answer.rateLimited) return answer.id;
      await delay(answer.rateLimited.retryAfterMs + 50);
    }
  };
  // These are older than the newest page when a member comes back.
  const old = {alice: {}, bob: {}};
  for (const [who, other] of [["alice", "bob"], ["bob", "alice"]]) {
    for (const [name, author, content] of [["edit", who, "A plain note"], ["gone", who, "Orchard windfall"], ["unpin", who, "A pinned note"],
      ["pin", other, "A note to pin"], ["top", other, "A popular note"], ["back", other, "A note liked once"]]) old[who][name] = await write(author, `${content} for ${who}`);
  }
  const filled = Promise.all(["alice", "bob"].map(async who => { for (let n = 1; n <= 23; n++) await write(who, `Small talk ${n} by ${who}`); }));

  const {members} = await host.owner.directory();
  const byId = id => members.find(member => member.id === id);
  const named = text => text.replace(/<@(\d+)>/g, (_, id) => "@" + members.find(member => member.discordId === id).name);
  async function open(who, view) {
    await signIn({...view, operator: host, actor: who});
    const {client, bridge: {via, faults}} = view, {page} = client, me = byId(phones[who].memberId);
    await page.evaluate(() => { window.everydayMark = true; });
    const row = id => page.locator(`[id="ic-post-${id}"]`);
    const button = (scope, name) => scope.getByRole("button", {name, exact: true});
    const picker = page.getByRole("dialog", {name: "Reaction Picker"});
    const get = async path => {
      const response = await api(host, sessionOf(host, via), path);
      assert.equal(response.status, 200, `The host refused ${who} ${path.split("?")[0]}`);
      return response.json();
    };
    const menu = async (id, item, options) => {
      await row(id).getByRole("article").click({button: "right"});
      await client.menu.getByRole("menuitem", {name: item, exact: true}).click(options);
      await client.menu.waitFor({state: "hidden"});
    };
    return {
      who, me, client, page, via, faults, phone: phones[who], row, button, menu, get,
      // What the host says to this member, in the form of the screen.
      async told() {
        const messages = [];
        for (let cursor = ""; cursor !== null;) {
          const {messages: rows, nextCursor} = await get(`/channels/${channel}/messages?${cursor && `cursor=${cursor}&`}with=reactions,pins,mentions,polls`);
          messages.unshift(...rows);
          cursor = nextCursor;
        }
        const rows = messages.map(({id, authorId, content, editedAt, replyTo, mentions, pinned, reactions = [], poll}) => {
          const most = poll && Math.max(...poll.answers.map(({count}) => count));
          const results = poll?.ended || poll?.answers.some(answer => answer.me);
          return {id, author: byId(authorId).name, text: poll ? "" : named(content), edited: !!editedAt,
            quote: replyTo ? named(messages.find(message => message.id === replyTo).content) : null,
            mentioned: !!mentions && (mentions.everyone || mentions.members.includes(me.id)), pinned: !!pinned,
            reactions: reactions.map(({emoji, count, me}) => [emoji, count, me]),
            poll: poll ? {question: poll.question, votes: poll.answers.reduce((sum, {count}) => sum + count, 0), ended: poll.ended,
              answers: poll.answers.map(({text, count, me}) => [text, results ? count : null, me, poll.ended && count > 0 && count === most])} : null};
        });
        const [{channels}, {positions}] = await Promise.all([phones[who].directory(), get("/read-state?mentions=true")]);
        const number = id => Number(id?.slice(4) ?? 0);
        const unread = channels.map(({id, name, latestMessageId}) => {
          const at = positions.find(position => position.channel === id);
          const news = number(latestMessageId) > number(at?.message);
          return [name, news, news ? at?.mentions ?? 0 : 0];
        });
        return {rows, unread, icon: [unread.some(([, news]) => news), unread.reduce((sum, [,, mentions]) => sum + mentions, 0)]};
      },
      async drawn(names) {
        const count = async locator => Number(await locator.locator(".ic-mention-count").allInnerTexts().then(([text]) => text ?? 0));
        const unread = [];
        for (const name of names) unread.push([name, (await client.roomState(name)).unread, await count(client.room(name))]);
        return {rows: await drawRows(page), unread, icon: [await client.pin().getAttribute("data-unread") === "true", await count(client.pin())]};
      },
      // Waits until the screen shows what the host says, and answers with it.
      async agrees(label, milliseconds = CATCH_UP_MS) {
        let told;
        await client.eventually(async () => {
          told = await this.told();
          const drawn = await this.drawn(told.unread.map(([name]) => name));
          for (const [index, {quote}] of told.rows.entries()) {
            // The quote also has its author's name.
            if (quote && drawn.rows[index]?.quote?.endsWith(quote)) drawn.rows[index].quote = quote;
          }
          const wrong = [];
          for (const part of ["unread", "icon"]) if (JSON.stringify(drawn[part]) !== JSON.stringify(told[part])) wrong.push([part, drawn[part], told[part]]);
          for (let index = 0; index < Math.max(drawn.rows.length, told.rows.length); index++) {
            const pair = [drawn.rows[index], told.rows[index]].map(value => JSON.stringify(value));
            if (pair[0] !== pair[1]) wrong.push(pair);
          }
          if (wrong.length) await delay(1000);
          return wrong.slice(0, 2);
        }, [], `${label}: ${who}'s screen must show what the host says`, milliseconds).catch(error => { throw new Error(error.message.replaceAll("\n", " ")); });
        return told;
      },
      async enter() {
        await client.openRoom(room);
        await client.eventually(async () => {
          if (await page.getByText("Beginning of channel").count()) return true;
          const more = button(page, "Load older messages");
          if (await more.count() && await more.getAttribute("aria-disabled") !== "true") await more.click();
          return false;
        }, true, `${who} must be able to load all older messages`, 30_000);
      },
      readOn: () => page.locator(".ic-history .ic-scroller").evaluate(node => { node.scrollTop = node.scrollHeight; }),
      async mention(other, text) {
        await client.composer.click();
        await page.keyboard.type("@" + other.me.name.split(" ").at(-1));
        await page.getByRole("listbox", {name: /^Members/}).getByRole("option").filter({hasText: other.me.name}).waitFor();
        await page.keyboard.press("Tab");
        await page.keyboard.type(text);
        await page.keyboard.press("Enter");
        await client.row(text).waitFor();
      },
      async react(id, name) {
        await client.action(row(id).locator(".ic-message"), "Add Reaction");
        await picker.waitFor();
        await page.keyboard.type(name);
        await picker.locator(`button[data-name="${name}"], [role="gridcell"] button`).first().waitFor();
        await page.keyboard.press("Enter");
        await picker.waitFor({state: "hidden"});
      },
      toggle: (id, emoji) => row(id).locator(`.ic-reactions [role="button"][aria-pressed]:has(img[data-name="${emoji}"])`).click(),
      async pin(id) {
        await menu(id, "Pin Message");
        await button(page.getByRole("dialog", {name: "Pin Message"}), "Pin").click();
        await row(id).locator(".ic-pin-mark").waitFor();
      },
      async poll(question) {
        await button(page.locator(".ic-composer"), "More message options").click();
        await client.choose("Create Poll");
        const dialog = page.getByRole("dialog", {name: "Create a Poll"});
        for (const [name, text] of [["Question", question], ["Answer 1", "Pears"], ["Answer 2", "Plums"]]) await dialog.getByRole("textbox", {name, exact: true}).fill(text);
        await button(dialog, "Post").click();
        await dialog.waitFor({state: "hidden"});
      },
      async vote(question, index) {
        const card = page.locator(".ic-poll").filter({hasText: question});
        await card.getByRole("radio").nth(index).click();
        await button(card, "Vote").click();
        await button(card, "Remove Vote").waitFor();
      }
    };
  }
  const alice = await open("alice", first), bob = await open("bob", await openSecond());
  const both = [alice, bob];
  await filled;
  for (const screen of both) await screen.enter();

  async function away(actor, other, number) {
    const mine = old[actor.who], ended = `Which tree first, ${number}?`, open = `Which basket next, ${number}?`;
    // Something to take back, to unpin and to end later. Everybody is connected.
    await actor.client.openRoom("general");
    for (const count of ["first", "second"]) await actor.mention(other, `${count} call, ${number}`);
    await actor.enter();
    await actor.react(mine.back, "wave");
    await other.react(mine.top, "wave");
    await actor.pin(mine.unpin);
    await actor.poll(ended);
    await other.vote(ended, 0);
    for (const screen of both) await screen.readOn();
    const before = await other.agrees("Before the cut");
    assert.deepEqual(before.unread.find(([name]) => name === "general"), ["general", true, 2]);

    other.faults.offline = true;
    host.desktopSockets(other.via).forEach(socket => socket.terminate());
    await other.page.getByText("Can’t refresh messages.").waitFor();
    const names = before.unread.map(([name]) => name), frozen = await other.drawn(names);
    // The other member's own second device reads both calls. The third one comes afterwards.
    const {channels} = await other.phone.directory();
    await other.phone.markRead(channels.find(({id}) => id === "general").latestMessageId);
    await actor.client.openRoom("general");
    await actor.mention(other, `third call, ${number}`);
    await actor.enter();

    await actor.client.action(actor.row(mine.edit), "Edit Message");
    const field = actor.page.locator(".ic-inline-edit textarea");
    await field.fill(`An orchard note, corrected ${number}`);
    await field.press("Enter");
    await field.waitFor({state: "hidden"});
    await actor.menu(mine.gone, "Delete Message");
    await actor.button(actor.page.getByRole("alertdialog"), "Delete").click();
    await actor.row(mine.gone).waitFor({state: "hidden"});
    await actor.toggle(mine.back, wave);
    await actor.toggle(mine.top, wave);
    await actor.react(mine.top, "pizza");
    await actor.menu(mine.unpin, "Unpin Message", {modifiers: ["Shift"]});
    await actor.row(mine.unpin).locator(".ic-pin-mark").waitFor({state: "hidden"});
    await actor.pin(mine.pin);
    await actor.page.locator("li").filter({hasText: ended}).getByRole("article").click({button: "right"});
    await actor.client.choose("End Poll Now");
    const confirmation = actor.page.getByRole("alertdialog", {name: "End Poll Now?"});
    await actor.button(confirmation, "Okay").click();
    // The end changes the list, which would scroll a toolbar away from under the mouse. So would
    // the confirmation, which covers the list for a moment longer: Playwright then tries other
    // places for the row, one of them at the upper edge, where the toolbar is out of sight.
    await actor.page.locator(".ic-poll").filter({hasText: ended}).getByText("Poll closed", {exact: true}).waitFor();
    await confirmation.waitFor({state: "hidden"});
    await actor.client.action(actor.row(mine.top), "Reply");
    await actor.client.write(`An orchard answer ${number}`);
    await actor.client.row(`An orchard answer ${number}`).waitFor();
    await actor.poll(open);
    await actor.vote(open, 1);
    await actor.mention(other, `to the orchard, ${number}`);
    await actor.readOn();
    assert.deepEqual(await other.drawn(names), frozen, "Nothing may reach a window that is cut off");

    const from = host.events.length;
    other.faults.offline = false;
    await other.client.eventually(() => host.events.slice(from).some(({via, op}) => via === other.via && op === "ready"), true, "The live socket must come back", RETURN_MS);
    await other.page.getByText("Can’t refresh messages.").waitFor({state: "hidden"});
    await other.readOn();
    // Compare with fixed values too, so that a screen and a host that are wrong together do not pass.
    for (const screen of both) {
      const {rows, unread} = await screen.agrees("After the cut"), at = id => rows.find(row => row.id === id);
      const own = screen === actor, poll = question => rows.find(row => row.poll?.question === question).poll;
      assert.equal(at(mine.gone), undefined);
      assert.deepEqual([at(mine.edit).text, at(mine.edit).edited], [`An orchard note, corrected ${number}`, true]);
      assert.deepEqual([at(mine.back).reactions, at(mine.top).reactions], [[], [[wave, 2, true], [pizza, 1, own]]]);
      assert.deepEqual([at(mine.unpin).pinned, at(mine.pin).pinned], [false, true]);
      assert.deepEqual(poll(ended), {question: ended, votes: 1, ended: true, answers: [["Pears", 1, !own, true], ["Plums", 0, false, false]]});
      assert.deepEqual(poll(open), {question: open, votes: 1, ended: false, answers: [["Pears", own ? 0 : null, false, false], ["Plums", own ? 1 : null, own, false]]});
      assert.deepEqual(rows.slice(-3).map(({text, quote, mentioned}) => [text, quote, mentioned]), [
        [`An orchard answer ${number}`, at(mine.top).text, !own], ["", null, false], [`@${other.me.name} to the orchard, ${number}`, null, !own]]);
      assert.deepEqual(unread.filter(([name]) => ["general", room].includes(name)), [["general", !own, own ? 0 : 1], [room, false, 0]]);
    }
    console.log(`member-everyday: ${other.who} was cut off, came back and agrees with the host and ${actor.who}`);
  }
  await away(alice, bob, 1);
  await away(bob, alice, 2);

  for (const {client, page, button, get, who} of both) {
    const {pins} = await get(`/channels/${channel}/pins`);
    assert.deepEqual(pins.map(({message}) => message.id), [old.bob.pin, old.alice.pin], "The host must have both pins, the newest first");
    await button(page, "Pinned Messages").click();
    const list = page.getByRole("dialog", {name: "Pinned Messages", exact: true});
    await client.eventually(() => list.getByRole("article").evaluateAll(items => items.map(item => item.dataset.pin)), pins.map(({message}) => message.id), `${who}'s list must have the host's pins`);
    await page.keyboard.press("Escape");
    await list.waitFor({state: "hidden"});
  }

  // A member can search five times in ten seconds, on screen and with direct requests together.
  const searches = new Map(both.map(screen => [screen, []]));
  async function turn(screen) {
    const times = searches.get(screen);
    if (times.length >= 5) await delay(Math.max(0, times.at(-5) + 11_000 - Date.now()));
    times.push(Date.now());
  }
  async function ask(screen, fields = {content: "orchard"}) {
    await turn(screen);
    const response = await api(host, sessionOf(host, screen.via), "/search", "POST", fields);
    return [response.status, await response.text()];
  }
  const panel = screen => screen.page.getByRole("region", {name: "Search Results"});
  const hits = async screen => ({
    rows: await panel(screen).getByRole("article").evaluateAll(items => items.map(item => [item.children[0].textContent, item.children[2].textContent])),
    status: await panel(screen).getByRole("status").allInnerTexts()
  });
  async function search(screen, text) {
    await turn(screen);
    const field = screen.page.locator(".ic-search input");
    await field.fill(text);
    await field.press("Enter");
  }
  const shows = (screen, rows, label) => screen.client.eventually(() => hits(screen), {rows, status: [`${rows.length} results shown`]}, label);
  const place = (screen, name) => (screen === alice ? "Starlight" : bob.me.name) + " · #" + name;
  const open6 = [[bob, `@Starlight to the orchard, 2`], [bob, "An orchard answer 2"], [alice, `@${bob.me.name} to the orchard, 1`], [alice, "An orchard answer 1"],
    [bob, "An orchard note, corrected 2"], [alice, "An orchard note, corrected 1"]].map(([author, text]) => [place(author, room), text]);
  const all = [[place(alice, host.hiddenName), secret], ...open6];

  const [status, without] = await ask(bob);
  assert.equal(status, 200);
  assert.deepEqual([JSON.parse(without).total, JSON.parse(without).messages.map(({content}) => named(content))], [6, open6.map(([, text]) => text)]);
  await alice.client.room(host.hiddenName).click();
  await alice.page.getByRole("log", {name: "Messages in " + host.hiddenName}).waitFor();
  await alice.client.write(secret);
  await alice.client.row(secret).waitFor();
  const unchanged = async label => assert.deepEqual(await ask(bob), [200, without], label);
  const clean = async label => {
    const html = await bob.page.locator("body").innerHTML();
    assert.ok(![host.hidden, host.hiddenName, secret].some(text => html.includes(text)), label);
  };
  await unchanged("A hit in a hidden channel must not change a byte of the answer");
  assert.deepEqual(await ask(bob, {content: "orchard", channel: host.hidden}), await ask(bob, {content: "orchard", channel: "no-such-channel"}), "A hidden channel must be refused like a missing one");
  await search(alice, "orchard");
  await shows(alice, all, "The owner must find the crew's message as well");
  await search(bob, "orchard");
  await shows(bob, open6, "The member must find the same messages without the crew's");
  await clean("The member's page must not know the hidden channel");
  const refusals = [];
  for (const name of [host.hiddenName, "no-such-channel"]) {
    await search(bob, "orchard in:" + name);
    await panel(bob).getByRole("status").filter({hasText: "unambiguous"}).waitFor();
    refusals.push(await panel(bob).innerText());
  }
  assert.equal(refusals[0].replaceAll(host.hiddenName, "no-such-channel"), refusals[1], "The filter must treat a hidden channel like a missing one");
  console.log("member-everyday: both searched, and the hidden channel stayed secret");

  // The owner gives the right and takes it away on screen, both while the member's results are open.
  const allow = async choice => {
    const settings = await openSettings(alice.client, "Channels");
    await alice.button(settings, `Edit ${host.hiddenName}, Text`).click();
    await alice.button(settings, "Permissions").click();
    await settings.getByRole("group", {name: "View Channels", exact: true}).getByRole("radio", {name: choice}).check();
    await alice.button(settings, "Save changes").click();
    if (choice === "Deny") await alice.button(settings, "Hide it anyway").click();
    await settings.getByRole("group", {name: "Unsaved changes"}).waitFor({state: "hidden"});
    await closeSettings(alice.client);
  };
  await search(bob, "orchard");
  await shows(bob, open6, "The member's results must be open");
  await allow(/^Default /);
  await bob.client.room(host.hiddenName).waitFor();
  await search(bob, "orchard");
  await shows(bob, all, "With the right, the member must find what the owner finds");
  await allow("Deny");
  await shows(bob, open6, "A right that is taken away must take its hit and count out of the open results");
  await bob.client.room(host.hiddenName).waitFor({state: "hidden"});
  await clean("Nothing of the channel may stay on the member's page");
  await unchanged("After the loss the answer must be the old one");
  await search(bob, "orchard");
  await shows(bob, open6, "A new search must find what it found at first");
  await clean("A new search must not bring the channel back");
  await change({action: "delete", id: host.hidden, name: host.hiddenName});
  await unchanged("Without the channel the answer must be the same");
  for (const {page} of both) assert.ok(await page.evaluate(() => window.everydayMark), "No client may have been loaded again");
}
