/* global window, document -- evaluated in the page */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {results} from "../lib/config.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "A member's mentions show numbers and alerts on two signed-in Vesktop profiles, and go once read or lost";
export const limit = 300_000;

const room = "arcade-fixture";

// The fence hides the system's notifications. Discord takes the constructor when it loads, so
// its own code runs up to this point.
function recordNotifications() {
  window.harnessAlerts = [];
  window.Notification = class {
    static permission = "granted";
    static requestPermission = async () => "granted";
    constructor(name, {body, icon, tag}) {
      Object.assign(this, {title: name, body, icon, tag, open: true});
      window.harnessAlerts.push(this);
    }
    close() { this.open = false; }
  };
}

export async function run({operators: [host], openSecond, ...first}) {
  const arcade = host.second;
  await host.post("general", "The fixture owner opens the reef");

  async function open(screen, actor) {
    const {client, session, bridge: {via}} = screen, {page} = client;
    await session.context.addInitScript(recordNotifications);
    await page.reload({waitUntil: "domcontentloaded"});
    const discord = await signIn({...screen, operator: host, actor});
    // The web app starts with desktop notifications off. This is what its settings page does.
    await page.evaluate(() => window.Vencord.Webpack.Common.FluxDispatcher.dispatch({type: "NOTIFICATIONS_SET_DESKTOP_TYPE", desktopType: "ALL"}));
    const badge = locator => locator.locator(".ic-mention-count").allInnerTexts();
    return {client, page, via, discord, session,
      alerts: () => page.evaluate(() => window.harnessAlerts.map(({title, body, open}) => ({title, body, open}))),
      async shows(name, number, label) {
        await client.eventually(async () => ({room: await badge(client.room(name)), icon: await badge(client.pin())}),
          {room: number ? [number] : [], icon: number ? [number] : []}, label, 25_000);
      },
      async bodies(expected, label) {
        await client.eventually(async () => (await this.alerts()).map(({body, open}) => (open ? "" : "closed: ") + body), expected, label, 25_000);
      },
      focus: value => page.evaluate(focused => {
        document.hasFocus = () => focused;
        window.dispatchEvent(new Event(focused ? "focus" : "blur"));
      }, value)
    };
  }
  const phone = await open(first);
  await phone.client.eventually(() => host.received.some(({method, path, status}) => method === "POST" && path.endsWith("/read-state") && status === 200), true,
    "The first visit must save that nothing here is new");
  const laptop = await open(await openSecond(), "bob");
  const screens = [phone, laptop];
  const {members, name: community} = await host.owner.directory();
  const bob = members.find(({id}) => id !== host.owner.memberId);
  const you = `<@${bob.discordId}>`;
  const tracked = () => screens.flatMap(({session}) => session.answered).filter(({url}) => /\/(?:science|metrics)/.test(url ?? "")).length;
  const before = tracked();

  await host.post(arcade, `${you} the **reef** is open`);
  for (const screen of screens) {
    await screen.shows(room, "1", "The mention must show its number on the channel and the icon");
    await screen.bodies([`@${bob.name} the **reef** is open`], "The mention must alert once");
    assert.equal((await screen.alerts())[0].title, `Starlight (#${room}, ${community})`);
  }
  await host.post(arcade, "@everyone high tide");
  await host.post(arcade, "Nobody in particular");
  await host.post(host.hidden, `${you} only the crew may read this`);
  const two = [`closed: @${bob.name} the **reef** is open`, "@everyone high tide"];
  for (const screen of screens) {
    await screen.shows(room, "2", "Everyone must count, and an ordinary message must not");
    await screen.bodies(two, "The channel must have one open alert");
  }
  await phone.page.mouse.move(700, 400);
  await phone.page.screenshot({path: join(results, "member-alerts-numbers.png"), animations: "disabled"});
  console.log("member-alerts: numbers and alerts on both screens");

  // A new connection repeats nothing.
  for (const {via} of screens) host.desktopSockets(via).forEach(socket => socket.terminate());
  for (const {client, via} of screens) await client.eventually(() => host.desktopSockets(via).some(socket => socket.readyState === socket.OPEN), true, "The socket must come back");
  await delay(5000);
  for (const screen of screens) {
    await screen.shows(room, "2", "The number must stay after a reconnect");
    await screen.bodies(two, "A reconnect must not repeat an alert");
  }

  // The click works from a Discord channel, and what it reads leaves the other device.
  await phone.client.leaveThroughDiscord();
  await phone.client.closed(phone.discord, "The Discord channel must be back");
  assert.deepEqual(await phone.client.pin().locator(".ic-mention-count").allInnerTexts(), ["2"], "The icon must keep its number");
  await phone.page.evaluate(() => window.harnessAlerts.at(-1).onclick({}));
  await phone.page.getByRole("log", {name: "Messages in " + room}).waitFor();
  await phone.client.row("high tide").waitFor();
  for (const screen of screens) {
    await screen.shows(room, undefined, "Reading must take the number away on both devices");
    await screen.client.eventually(async () => (await screen.alerts()).some(({open}) => open), false, "Reading must close the alert on both devices", 25_000);
  }
  console.log("member-alerts: a reconnect, a click and the other device");

  // Both devices have general in front. Only the one without focus may alert.
  await phone.client.openRoom("general");
  const count = async () => Promise.all(screens.map(async screen => (await screen.alerts()).length));
  const earlier = await count();
  await laptop.focus(false);
  await host.post("general", `${you} are you there?`);
  await laptop.client.eventually(async () => (await laptop.alerts()).length, earlier[1] + 1, "The open channel must alert without focus");
  await phone.client.row("are you there?").waitFor();
  await delay(3000);
  assert.deepEqual(await count(), [earlier[0], earlier[1] + 1], "A channel in front of the member must not alert");
  await laptop.focus(true);

  // A hidden window reads its open channel only when somebody mentions the member there.
  await phone.client.openRoom(room);
  await laptop.client.eventually(async () => (await laptop.alerts()).some(({open}) => open), false, "Reading on the other device must close the alert", 25_000);
  const pages = from => host.received.slice(from).filter(({method, path, via}) =>
    method === "GET" && via === laptop.via && path.split("?", 1)[0].endsWith("/channels/general/messages")).length;
  await laptop.client.setHidden(true);
  await delay(2000);
  const from = host.received.length;
  await host.post("general", "Nobody has to look at this");
  await delay(6000);
  assert.equal(pages(from), 0, "A hidden window must not read for an ordinary message");
  await host.post("general", `${you} the window is hidden`);
  await laptop.client.eventually(async () => (await laptop.alerts()).at(-1), {title: `Starlight (#general, ${community})`, body: `@${bob.name} the window is hidden`, open: true},
    "A hidden window must alert for its open channel", 25_000);
  assert.equal(pages(from), 1, "One page must be enough for the alert");
  await laptop.client.setHidden(false);
  await laptop.client.row("the window is hidden").waitFor();
  await laptop.client.eventually(async () => (await laptop.alerts()).some(({open}) => open), false, "Reading must close the alert", 25_000);
  await phone.client.openRoom("general");
  const [, shownBefore] = await count();

  // Discord's own streamer mode holds back the alert and leaves the number.
  const streamer = value => laptop.page.evaluate(enabled => window.Vencord.Webpack.Common.FluxDispatcher.dispatch({type: "STREAMER_MODE_UPDATE", key: "enabled", value: enabled}), value);
  await streamer(true);
  await host.post(arcade, `${you} low tide`);
  await phone.client.eventually(async () => (await phone.alerts()).at(-1), {title: `Starlight (#${room}, ${community})`, body: `@${bob.name} low tide`, open: true}, "The other device must alert", 25_000);
  for (const screen of screens) await screen.shows(room, "1", "Streamer mode must not hide the number");
  assert.equal((await count())[1], shownBefore, "Streamer mode must hold back the alert");
  await streamer(false);

  // The channel goes, and with it everything about it. It is not announced again when it comes back.
  await host.deny(arcade, "0", "1024");
  await phone.client.eventually(() => phone.client.room(room).count(), 0, "The channel must disappear with the right to see it");
  await phone.client.eventually(async () => ({icon: await phone.client.pin().locator(".ic-mention-count").count(), open: (await phone.alerts()).some(({open}) => open)}),
    {icon: 0, open: false}, "A lost channel must take its number and alert away");
  await host.deny(arcade, "1024", "0");
  const last = await count();
  for (const screen of screens) await screen.shows(room, "1", "The host still knows the unread mention");
  assert.deepEqual(await count(), last);

  await host.post(arcade, `${you} goodbye`);
  for (const screen of screens) await screen.client.eventually(async () => (await screen.alerts()).at(-1)?.body, `@${bob.name} goodbye`, "Both devices must alert", 25_000);
  const {generation} = (await host.owner.directory()).members.find(({id}) => id === bob.id);
  assert.deepEqual(await host.owner.moderate({kind: "kick", target: bob.id, generation}, randomUUID()), {state: "done"});
  for (const screen of screens) {
    await screen.client.eventually(async () => ({icon: await screen.client.pin().locator(".ic-mention-count").count(), open: (await screen.alerts()).some(({open}) => open)}),
      {icon: 0, open: false}, "Whoever is out must keep neither number nor alert", 25_000);
  }
  assert.equal(tracked(), before, "An alert must tell Discord nothing");
  console.log("member-alerts: focus, a hidden window, streamer mode, a lost channel and the end of the membership");
}
