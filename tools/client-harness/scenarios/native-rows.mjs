import assert from "node:assert/strict";

export const title = "Messages use Discord's own rows";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  await client.openRoom("general");
  const {channels, members} = await operator.guild();
  const history = (await operator.history(channels.find(channel => channel.intercord_id === "general").id)).reverse();
  assert.ok(history.length > 1 && members.length > 1);
  await client.eventually(() => client.rows.count(), history.length, "Every message must have a row");
  // The plugin draws .ic-message-fallback itself when Discord's row is unavailable or throws.
  assert.equal(await client.page.locator(".ic-message-fallback").count(), 0, "No row may use the fallback");
  assert.equal(await client.rows.getByRole("article").count(), history.length, "Every row must be Discord's article");

  // A row without a header belongs to the author above it.
  const rows = await client.rows.evaluateAll(items => items.map(item => ({
    text: item.innerText, author: item.querySelector('[class^="username_"]')?.innerText.trim()
  })));
  let author;
  const shown = rows.map(row => author = row.author ?? author);
  assert.deepEqual(shown, history.map(message => message.author.global_name), "Every row must show its author");
  // Discord draws emoji as images, which have no inner text.
  const plain = value => value.replace(/\p{Extended_Pictographic}/gu, "").trim();
  history.forEach((message, index) => assert.ok(rows[index].text.includes(plain(message.content)), `Row ${index} must show its message`));
}
