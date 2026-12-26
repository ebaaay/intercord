import assert from "node:assert/strict";

export const title = "Another client's post appears without a reload";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  await client.eventually(() => operator.sockets.filter(socket => socket.readyState === WebSocket.OPEN).length, 1,
    "The client must subscribe to live changes");
  const before = await client.rows.count();
  const {id} = await operator.post("general", "From the second client");
  await client.row("From the second client").waitFor();
  assert.equal(await client.rows.count(), before + 1);
  assert.equal(await client.page.locator(`[id="ic-post-${id}"]`).count(), 1, "The row must carry the operator's message ID");
}
