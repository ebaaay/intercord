/* global document -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "The channel list shows the open channel and stays where it is scrolled";

// More channels than fit, above those of the lab, and a topic that can change.
let topic = "";
export const extend = methods => ({
  async community(address) {
    const directory = await methods.community(address);
    const [first] = directory.channels;
    const extra = Array.from({length: 15}, (_, index) => ({...first, id: "extra-" + index, name: "extra-" + index, discordId: undefined}));
    return {...directory, channels: [...extra, ...directory.channels].map(channel => channel.name === "hardware" && topic ? {...channel, topic} : channel)};
  }
});

export async function run({client}) {
  const {page} = client;
  await page.setViewportSize({width: 1400, height: 420});
  await client.discordChannel();
  // Measures only what is on screen, because the list keeps just the rows around it.
  const seen = name => page.evaluate(name => {
    const row = document.getElementById("ic-channel-" + name)?.getBoundingClientRect();
    if (!row) return false;
    const hit = document.elementFromPoint(row.left + row.width / 2, row.top + row.height / 2);
    return !!hit && !!document.getElementById("ic-channel-" + name).closest(".ic-channel, li").contains(hit);
  }, name);
  const list = value => page.evaluate(value => {
    let box = document.querySelector(".ic-channel");
    while (box.scrollHeight <= box.clientHeight + 20 || !/auto|scroll/.test(document.defaultView.getComputedStyle(box).overflowY)) box = box.parentElement;
    if (value !== undefined) box.scrollTop = value;
    return {top: Math.round(box.scrollTop), room: box.scrollHeight - box.clientHeight};
  }, value);

  await client.open();
  await client.eventually(() => seen("general"), true, "The open channel must be in view on the first visit");
  await list(99_999);
  await client.eventually(async () => { const {top, room} = await list(); return room > 300 && room - top < 2; }, true, "The list must scroll to its end");
  await client.room("hardware").click();
  await page.getByRole("log", {name: "Messages in hardware"}).waitFor();

  await list(0);
  await client.eventually(async () => (await list()).top, 0, "The list must scroll to its start");
  topic = "A topic that has changed";
  await client.eventually(async () => {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return page.getByText(topic).count();
  }, 1, "The changed directory must arrive");
  // The jump came with the new directory, so look again after it is painted.
  await page.evaluate(() => new Promise(resolve => document.defaultView.requestAnimationFrame(() => document.defaultView.requestAnimationFrame(resolve))));
  assert.equal((await list()).top, 0, "Another directory must not move the list");

  // Leaving and coming back starts a new list.
  await client.leaveThroughDiscord();
  await client.open();
  await client.eventually(() => seen("hardware"), true, "The open channel must be in view after coming back");
}
