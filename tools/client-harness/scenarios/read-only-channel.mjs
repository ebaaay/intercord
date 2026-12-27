import assert from "node:assert/strict";

export const title = "Read-only channels offer no writing";
export async function run({client, operators: [operator]}) {
  // An own message from before the guest lost the right to post is the hardest case.
  const own = await operator.post("high-scores", "Posted while it was allowed");
  await operator.restart({"high-scores": [{type: "member", id: "guest", allow: "0", deny: "2048"}]});
  await client.discordChannel();
  await client.open();
  await client.composer.waitFor();

  for (const [name, text, notice] of [
    ["announcements", "Saturday's arcade meetup", "You don’t have permission to post announcements here."],
    ["high-scores", "Posted while it was allowed", "You don’t have permission to send messages in this channel."]
  ]) {
    await client.openRoom(name);
    await client.page.getByText(notice).waitFor();
    assert.equal(await client.composer.count(), 0, "No text box may be offered");
    const row = client.row(text);
    await row.getByRole("article").hover();
    const toolbar = row.getByRole("group").locator("[aria-label]");
    await client.eventually(() => toolbar.evaluateAll(items => items.map(item => item.getAttribute("aria-label"))), ["More"],
      `#${name} must not offer Edit or Reply`);
    await row.getByRole("article").click({button: "right"});
    assert.deepEqual(await client.menuItems(), ["Copy Text", "Copy Message ID"], `#${name} must not offer Edit, Reply or Delete`);
    await client.closeMenu();
    await row.getByRole("article").focus();
    await client.page.keyboard.press("Shift+Delete");
    await client.page.keyboard.type("Not allowed");
    await client.page.keyboard.press("Enter");
    await client.openRoom("general");
  }
  assert.equal(operator.received.filter(request => request.via === "desktop" && request.method !== "GET").length, 0);

  // Hiding a control is not enforcement. The operator must refuse the same writes.
  const headers = {authorization: "Bearer " + operator.token, "content-type": "application/json"};
  const messages = room => `/v1/channels/${room}/messages`;
  for (const [method, path, body] of [
    ["POST", messages("announcements"), {content: "Not allowed", nonce: "readonly1"}],
    ["POST", messages("high-scores"), {content: "Not allowed", nonce: "readonly2"}],
    ["PATCH", messages("high-scores") + "/" + own.id, {content: "Not allowed"}],
    ["DELETE", messages("high-scores") + "/" + own.id]
  ]) assert.equal((await operator.request("check", path, {method, headers, body: body && JSON.stringify(body)})).status, 403, method + " " + path);
}
