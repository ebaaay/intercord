import assert from "node:assert/strict";

export const title = "Send, reply, edit and delete";
export async function run({client, operators: [operator]}) {
  const writes = method => operator.received.filter(request => request.via === "desktop" && request.method === method);
  const contents = async () => (await (await operator.request("check", "/v1/channels/general/messages")).json()).map(message => message.content);
  await client.discordChannel();
  await client.open();

  await client.write("First from the harness");
  await client.row("First from the harness").waitFor();
  assert.equal(writes("POST").length, 1);

  // Not the newest message, so a reply to whatever came last would be noticed.
  const {channels} = await operator.guild();
  const target = (await operator.history(channels.find(channel => channel.intercord_id === "general").id))
    .find(message => message.intercord_id === "general-5");
  await client.action(client.row(target.content), "Reply");
  await client.write("Reply from the harness");
  const reply = client.row("Reply from the harness");
  await reply.locator(".ic-quote").filter({hasText: target.content}).filter({hasText: target.author.global_name}).waitFor();
  assert.equal(JSON.parse(writes("POST")[1].body).message_reference.message_id, target.id, "The operator must receive the message replied to");

  await client.action(reply, "Edit Message");
  await client.page.locator(".ic-inline-edit textarea").fill("Edited in the harness");
  await client.page.keyboard.press("Enter");
  await client.row("Edited in the harness").waitFor();
  await client.eventually(async () => (await contents()).at(-1), "Edited in the harness", "The operator must store the edit");

  await client.row("Edited in the harness").getByRole("article").click({button: "right"});
  await client.page.getByRole("menuitem", {name: "Delete Message"}).click();
  const dialog = client.page.getByRole("alertdialog");
  await dialog.waitFor();
  assert.equal(writes("DELETE").length, 0, "Nothing may be deleted before confirmation");
  await dialog.getByRole("button", {name: "Delete"}).click();
  await client.eventually(() => client.row("Edited in the harness").count(), 0, "The row must disappear");
  assert.ok(!(await contents()).includes("Edited in the harness"), "The operator must delete the message");
}
