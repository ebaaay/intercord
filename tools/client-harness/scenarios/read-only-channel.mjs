import assert from "node:assert/strict";

export const title = "A read-only channel has no editor";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  await client.composer.waitFor();
  await client.openRoom("announcements");
  await client.page.getByText("You don’t have permission to send messages in this channel.").waitFor();
  assert.equal(await client.composer.count(), 0, "No text box may be offered");
  await client.page.keyboard.type("Not allowed");
  await client.page.keyboard.press("Enter");

  // Hiding the editor is not enforcement. The operator must refuse the same write.
  const refused = await operator.request("check", "/v1/channels/announcements/messages", {
    method: "POST", headers: {authorization: "Bearer " + operator.token, "content-type": "application/json"},
    body: JSON.stringify({content: "Not allowed", nonce: "readonly"})
  });
  assert.equal(refused.status, 403);
  assert.equal(operator.received.filter(request => request.via === "desktop" && request.method !== "GET").length, 0);
}
