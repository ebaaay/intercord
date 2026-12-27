import assert from "node:assert/strict";

export const title = "A lost acknowledgement and Retry store one message";
export async function run({client, bridge, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  const before = await client.rows.count();
  bridge.faults.dropAcknowledgements = 1;
  await client.write("Sent exactly once");
  const alert = client.page.getByRole("alert").filter({hasText: "Couldn’t confirm delivery"});
  await alert.waitFor();
  await alert.getByRole("button", {name: "Retry"}).click();
  await alert.waitFor({state: "hidden"});
  await client.eventually(() => client.rows.count(), before + 1, "One row must be added");

  const posts = operator.received.filter(request => request.method === "POST").map(request => JSON.parse(request.body));
  assert.equal(posts.length, 2, "Retry must send again");
  assert.equal(new Set(posts.map(post => post.nonce)).size, 1, "Retry must reuse the nonce");
  const history = await (await operator.request("check", "/v1/channels/general/messages")).json();
  assert.equal(history.filter(message => message.content === "Sent exactly once").length, 1);
}
