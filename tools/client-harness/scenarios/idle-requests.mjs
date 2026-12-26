import assert from "node:assert/strict";

export const title = "Clients that do nothing leave the operator alone";
const settle = 12_000;
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// A connected client learns of changes over its live connection, so it reads no history while idle. Once a
// minute it refreshes the directory, which takes three requests. At most one of those falls into 12 seconds.
const idle = {history: 0, total: 3};
// A lost connection or a tab that comes back costs one directory refresh and up to three history reads: at the
// loss, at the reconnect and for a notice in between. The minute's own refresh may come on top.
const disturbed = {history: 3, total: 9};

export async function run({client, operators: [operator], openSecond}) {
  const quiet = async (label, limit, vias, disturb) => {
    const from = operator.received.length;
    await disturb?.();
    await sleep(settle);
    for (const name of vias) {
      const seen = operator.received.slice(from).filter(({via}) => via === name).map(({path}) => path);
      const history = seen.filter(path => path.includes("/messages")).length;
      assert.ok(history <= limit.history && seen.length <= limit.total,
        `${name} client, ${label}: ${history} history reads and ${seen.length} requests in all, but at most ${limit.history} and ${limit.total} are needed`);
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
  await quiet("doing nothing", idle, ["desktop"]);
  await quiet("after a lost connection", disturbed, ["desktop"], drop);
  // Without a change first: a changed directory replaces the refresh, which would hide a repeated one.
  await quiet("after its tab was hidden and shown", disturbed, ["desktop"], async () => {
    await client.setHidden(true);
    await sleep(1000);
    await client.setHidden(false);
  });

  // One check at once, then at most one every five seconds and one after the last switch. A check takes one
  // history read and three directory requests.
  const switched = Date.now(), limit = {};
  await quiet("after its tab was hidden and shown 40 times in a row", limit, ["desktop"], async () => {
    for (let turn = 0; turn < 40; turn++) {
      await client.setHidden(true);
      await sleep(50);
      await client.setHidden(false);
      await sleep(50);
    }
    limit.history = 2 + Math.floor((Date.now() - switched) / 5000);
    limit.total = 4 * limit.history + idle.total;
  });

  const sent = () => operator.received.filter(({via}) => via === "desktop").length;
  const before = sent();
  await client.setHidden(true);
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
  await quiet("after both lost their connection", disturbed, both, drop);
}
