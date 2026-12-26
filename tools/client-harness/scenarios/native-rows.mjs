import assert from "node:assert/strict";

export const title = "Messages use Discord's own rows";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  await client.openRoom("general");
  const history = await (await operator.request("check", "/v1/channels/general/messages")).json();
  assert.ok(history.length > 1);
  await client.eventually(() => client.rows.count(), history.length, "Every message must have a row");
  // The plugin draws .ic-message-fallback itself when Discord's row is unavailable or throws.
  assert.equal(await client.page.locator(".ic-message-fallback").count(), 0, "No row may use the fallback");
  assert.equal(await client.rows.getByRole("article").count(), history.length, "Every row must be Discord's article");
  const text = await client.rows.allInnerTexts();
  // Discord draws emoji as images, which have no inner text.
  const plain = value => value.replace(/\p{Extended_Pictographic}/gu, "").trim();
  history.forEach((message, index) => assert.ok(text[index].includes(plain(message.content)), `Row ${index} must show its message`));
}
