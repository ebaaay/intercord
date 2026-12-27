import assert from "node:assert/strict";

export const title = "Two hosts with overlapping IDs stay separate";
export const hosts = ["intercord.test", "second.test"];
export async function run({client, operators: [first, second]}) {
  assert.equal(await first.community(), await second.community(), "The community IDs must overlap");
  const [one, two] = [await first.post("general", "Only on the first host"), await second.post("general", "Only on the second host")];
  assert.equal(one.id, two.id, "The message IDs must overlap");
  await client.discordChannel();

  await client.open(0);
  await client.row("Only on the first host").waitFor();
  assert.equal(await client.row("Only on the second host").count(), 0);
  await client.write("Written to the first host");
  await client.row("Written to the first host").waitFor();
  await client.openRoom("nintendo");

  await client.open(1);
  await client.row("Only on the second host").waitFor();
  assert.equal(await client.row("on the first host").count(), 0, "The second host must not show the first one's rows");
  assert.equal(await client.row("to the first host").count(), 0);
  await client.write("Written to the second host");
  await client.row("Written to the second host").waitFor();

  await client.open(0);
  await client.page.getByRole("log", {name: "Messages in nintendo"}).waitFor();
  await client.openRoom("general");
  await client.row("Written to the first host").waitFor();
  assert.equal(await client.row("the second host").count(), 0);

  // Both hosts have been opened, so both have a saved read state. The new messages share an ID.
  const [here, there] = [await first.post("sega", "News on the first host"), await second.post("sega", "News on the second host")];
  assert.equal(here.id, there.id);
  const unread = async () => (await client.roomState("sega")).unread;
  await client.open(1);
  await client.open(0);
  await client.eventually(unread, true, "The first host must show the new message as unread");
  await client.openRoom("sega");
  await client.row("News on the first host").waitFor();
  await client.room("sega").click({button: "right"});
  await client.eventually(() => client.menu.getByRole("menuitem", {name: "Mark As Read"}).getAttribute("aria-disabled"), "true",
    "Reading must clear the unread state");
  await client.closeMenu();
  await client.open(1);
  await client.eventually(unread, true, "Reading on one host must not mark the other host's message as read");

  const writes = operator => operator.received.filter(request => request.via === "desktop" && request.method === "POST")
    .map(request => JSON.parse(request.body).content);
  assert.deepEqual(writes(first), ["Written to the first host"]);
  assert.deepEqual(writes(second), ["Written to the second host"]);
  assert.ok(!JSON.stringify(first.received).includes(second.token) && !JSON.stringify(second.received).includes(first.token));
}
