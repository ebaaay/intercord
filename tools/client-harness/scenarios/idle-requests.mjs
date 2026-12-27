import assert from "node:assert/strict";

export const title = "Clients that do nothing leave the operator alone";
// Most of this scenario is waiting, and a busy computer adds the start of two browsers.
export const limit = 300_000;
const settle = 12_000;
// The live bridge gives a quiet client a notice every 20 seconds. The client must not read because of it.
const notice = 25_000;
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// A connected client learns of changes over its live connection, so it reads no history while idle. Once a
// minute it refreshes the directory, which takes three requests. At most one of those falls into 25 seconds.
const idle = {history: 0, total: 3};
// A lost connection or a tab that comes back costs one directory refresh and up to three history reads: at the
// loss, at the reconnect and for a notice in between. The minute's own refresh may come on top.
// At least one of each must come, or the client would go on showing what it missed.
const disturbed = {history: 3, total: 9, checks: 1};

export async function run({client, operators: [operator], openSecond}) {
  const quiet = async (label, allowed, vias, {disturb, wait = settle} = {}) => {
    const from = operator.received.length;
    await disturb?.();
    await sleep(wait);
    for (const name of vias) {
      const seen = operator.received.slice(from).filter(({via}) => via === name).map(({path}) => path);
      const history = seen.filter(path => path.includes("/messages")).length;
      const directories = seen.filter(path => path.includes("/guilds/")).length;
      const {checks = 0} = allowed;
      assert.ok(history >= checks && directories >= checks,
        `${name} client, ${label}: ${history} history and ${directories} directory reads, but at least ${checks} of each are needed`);
      assert.ok(history <= allowed.history && seen.length <= allowed.total,
        `${name} client, ${label}: ${history} history reads and ${seen.length} requests in all, but at most ${allowed.history} and ${allowed.total} are needed`);
    }
  };
  const connected = async clients => {
    await client.eventually(() => operator.sockets.filter(socket => socket.readyState === WebSocket.OPEN).length, clients, "Every client must be connected");
    await sleep(2000);
  };
  const drop = () => {
    for (const socket of operator.sockets) socket.close();
  };

  await client.discordChannel();
  await client.open();
  await connected(1);
  await quiet("doing nothing", idle, ["desktop"], {wait: notice});
  await quiet("after a lost connection", disturbed, ["desktop"], {disturb: drop});
  // Without a change first: a changed directory replaces the refresh, which would hide a repeated one.
  await quiet("after its tab was hidden and shown", disturbed, ["desktop"], {disturb: async () => {
    await client.setHidden(true);
    await sleep(1000);
    await client.setHidden(false);
  }});

  // One check at once, then at most one every five seconds and one after the last switch. A check takes one
  // history read and three directory requests.
  const switched = Date.now(), several = {};
  await quiet("after its tab was hidden and shown 40 times in a row", several, ["desktop"], {disturb: async () => {
    for (let turn = 0; turn < 40; turn++) {
      await client.setHidden(true);
      await sleep(50);
      await client.setHidden(false);
      await sleep(50);
    }
    several.history = 2 + Math.floor((Date.now() - switched) / 5000);
    several.total = 4 * several.history + idle.total;
    // The first and the one after the last switch.
    several.checks = 2;
  }});

  const sent = () => operator.received.filter(({via}) => via === "desktop").length;
  await client.setHidden(true);
  // After hiding, because a read may have started just before. The message below is what must stay unread.
  const before = sent();
  // A new message is the reason to read that a hidden client must leave for later.
  await operator.post("general", "Posted while the tab was hidden");
  await sleep(3000);
  assert.equal(sent(), before, "A hidden client must send nothing");
  await client.setHidden(false);
  await client.row("Posted while the tab was hidden").waitFor();

  const second = await openSecond();
  await second.client.discordChannel();
  await second.client.open();
  await connected(2);
  const both = ["desktop", "second desktop"];
  await quiet("beside another one", idle, both);
  await quiet("after both lost their connection", disturbed, both, {disturb: drop});
}
