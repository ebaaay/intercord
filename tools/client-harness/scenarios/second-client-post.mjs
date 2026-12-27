import assert from "node:assert/strict";

export const title = "Another client's post arrives over the live connection";
export async function run({client, operators: [operator]}) {
  const reads = () => operator.received.filter(({via, method, path}) => via === "desktop" && method === "GET" && path.includes("/messages"));
  await client.discordChannel();
  await client.open();
  await client.eventually(() => operator.events.some(({op}) => op === "ready"), true, "The client must subscribe to live changes");
  // The fallback polls every four seconds. Nine quiet seconds also rule out a poll at half that speed.
  const quiet = () => Date.now() - Math.max(...reads().map(({at}) => at)) > 9000;
  await client.eventually(quiet, true, "A live client must stop polling");

  const before = await client.rows.count();
  const posted = Date.now();
  const {id} = await operator.post("general", "From the second client");
  await client.row("From the second client").waitFor();
  assert.equal(await client.rows.count(), before + 1);
  assert.equal(await client.page.locator(`[id="ic-post-${id}"]`).count(), 1, "The row must carry the operator's message ID");
  const event = operator.events.find(({op, at}) => op === "event" && at >= posted);
  const read = reads().find(({at}) => at >= posted);
  assert.ok(event && read, "The message must arrive with a live event and a read");
  const delay = read.at - event.at;
  assert.ok(delay >= 0 && delay <= 1500, `The live event must cause the read that brought the message, but it came ${delay} ms after`);
}
