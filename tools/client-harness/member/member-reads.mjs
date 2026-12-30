import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "One member's unread channels on two signed-in Vesktop profiles";
export const limit = 300_000;

const text = "arcade-fixture", news = "news-fixture";
// Less than the minute after which a visible client asks without a notice.
const LIVE_MS = 25_000;

export async function run({operators: [host], openSecond, ...first}) {
  const device = ({client, bridge: {via}}) => {
    const {page} = client;
    const isReads = ({path}) => path.split("?", 1)[0].endsWith("/read-state");
    return {client, page, via,
      requests: (method, from = 0) => host.received.slice(from).filter(row => row.via === via && row.method === method && isReads(row)),
      notices: from => host.events.slice(from).filter(row => row.via === via && row.op === "reads").length,
      async shows(unread, label, milliseconds = LIVE_MS) {
        await client.eventually(async () => {
          const states = await Promise.all([text, news].map(async name => await client.room(name).count() && (await client.roomState(name)).unread ? name : ""));
          return {rooms: states.filter(Boolean), icon: await client.pin().getAttribute("data-unread") === "true"};
        }, {rooms: unread, icon: unread.length > 0}, label, milliseconds);
      },
      async open(name) {
        await client.room(name).click();
        await page.getByRole("log", {name: "Messages in " + name}).waitFor();
      },
      async choose(target, id) {
        await target.click({button: "right"});
        await client.menu.waitFor();
        await client.menu.locator(`[role="menuitem"][id$="${id}"]`).click();
        await client.menu.waitFor({state: "hidden"});
      }
    };
  };
  const settled = async (screen, from, label) => {
    await screen.client.eventually(() => screen.requests("POST", from).some(({status}) => status === 200), true, label);
  };

  await host.post("general", "The fixture owner opens the arcade");
  const {state, channel: announcements} = await host.owner.change({action: "create", channel: {name: news, type: "announcement", parent: null}});
  assert.equal(state, "saved", "The fixture owner must create an announcement channel");
  // The owner's native client may post only in channels that it knows.
  await host.owner.directory();

  const phone = device(first);
  let from = host.received.length;
  await signIn({...first, operator: host});
  await settled(phone, from, "The first visit must save that nothing here is new");
  await phone.shows([], "Nothing may be unread on the first visit");

  await host.post(host.second, "A new score");
  await host.post(announcements, "The arcade is open");
  await host.post(host.hidden, "Only the crew hears of this");
  // Nothing else has changed, so the client would read its directory again in eight minutes at the earliest.
  await phone.shows([text, news], "New messages in channels that were never opened must be unread", 10_000);
  const announced = () => new Set(host.events.filter(({op}) => op === "unread").map(({channel}) => channel));
  await phone.client.eventually(() => [...announced()].sort(), [host.second, announcements].sort(), "The host must announce both channels");
  assert.ok(!announced().has(host.hidden), "The host must not announce a channel that the member cannot see");
  await host.deny(announcements, "0", "2048");

  const second = await openSecond(), laptop = device(second);
  await signIn({...second, operator: host, actor: "bob"});
  await laptop.shows([text, news], "The same channels must be unread on the member's second device");

  let events = host.events.length;
  await phone.open(text);
  await phone.shows([news], "Opening a channel must clear its mark here");
  await laptop.shows([news], "Reading on one device must clear the mark on the other");
  assert.ok(laptop.notices(events), "The second device must hear of it over its socket");
  assert.equal(await laptop.client.row("A new score").count(), 0, "The second device must not have opened the channel");

  await phone.choose(phone.client.room(text), "mark-channel-unread");
  await laptop.shows([text, news], "Marking a channel as unread must show on the other device");
  await phone.open("general");
  await phone.shows([text, news], "The channel must stay unread where it was open and in view");

  // Both devices look at the same channel. Nobody may answer the other's mark.
  await laptop.open(text);
  await phone.shows([news], "Reading on the second device must clear the mark on the first");
  await phone.open(text);
  await delay(8000);
  from = host.received.length;
  await delay(12_000);
  assert.deepEqual([phone, laptop].map(screen => screen.requests("POST", from).length), [0, 0], "Two devices with one channel open must not go on marking it");

  await host.deny(announcements, "2048", "3072");
  for (const screen of [phone, laptop]) {
    await screen.client.eventually(() => screen.client.room(news).count(), 0, "The channel must disappear with the right to see it");
    await screen.shows([], "A channel that the member cannot see must leave no mark");
  }
  await host.deny(announcements, "3072", "2048");
  for (const screen of [phone, laptop]) await screen.shows([news], "The announcement must be unread again when the channel comes back");

  await phone.choose(phone.client.pin(), "mark-guild-read");
  for (const screen of [phone, laptop]) await screen.shows([], "Marking the whole server as read must clear both devices");
}
