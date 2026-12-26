/* global document -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Escape returns to the Discord conversation";
export async function run({client}) {
  const before = await client.discordChannel();
  const escape = () => client.page.keyboard.press("Escape");
  const popup = client.page.locator('[role="dialog"], [role="alertdialog"]');
  // Report every broken case, not only the first.
  const broken = [];
  const attempt = async work => {
    try {
      await work();
    } catch (error) {
      broken.push(error.message);
    }
    if (!(await client.discordView()).community) return;
    // Leave through Discord's own server list, which is a separate way out.
    if (await popup.count()) await client.page.reload();
    else await client.leaveThroughDiscord();
    await client.closed(before, "A click on a Discord server must close the community");
  };

  for (const [name, focus] of Object.entries({
    "the server pin": () => client.pin().focus(),
    "a message row": () => client.lastRow.focus(),
    "the composer": () => client.composer.click(),
    "a clicked channel": () => client.openRoom("nintendo")
  })) {
    await client.open();
    await focus();
    await attempt(async () => {
      await escape();
      await client.closed(before, "Escape from " + name);
      // Discord's editor takes the focus when its conversation returns.
      await client.eventually(() => client.composer.evaluate(editor => editor === document.activeElement), true,
        `Escape from ${name} must leave the focus in Discord's editor`);
    });
  }

  await client.open();
  await client.openRoom("general");
  await client.write("Escape target");
  const row = client.row("Escape target");
  await row.waitFor();
  const stays = async label => {
    await client.eventually(() => popup.count(), 0, label + " must close");
    assert.ok(await row.count(), `Escape must close ${label}, not the community`);
  };
  await attempt(async () => {
    await row.getByRole("article").click({button: "right"});
    await client.choose("Delete Message");
    await popup.waitFor();
    await escape();
    await stays("the delete dialog");

    // This popup leaves the focus in the message list.
    await client.rows.first().locator('[class^="username_"]').click();
    await popup.waitFor();
    await client.rows.first().getByRole("article").focus();
    await escape();
    await stays("the member popup");
  });

  if (!(await client.discordView()).community) await client.open();
  await attempt(async () => {
    await client.action(row, "Edit Message");
    const editor = client.page.locator(".ic-inline-edit textarea");
    await editor.fill("Unsaved text");
    // Away from the editor, so its own key handler is not what answers.
    await client.lastRow.focus();
    await escape();
    await client.eventually(() => editor.count(), 0, "Escape must close the open edit");
    assert.ok(await row.count(), "Escape must close the edit, not the community");
    await client.lastRow.focus();
    await escape();
    await client.closed(before, "A second Escape must leave");
  });
  // Friends has no editor to take the focus, so it must be on the pin and not lost.
  const friends = await client.openFriends();
  await client.open();
  await client.openRoom("nintendo");
  await attempt(async () => {
    await escape();
    await client.closed(friends, "Escape must return to Friends");
    await client.eventually(() => client.focusIsOnPin(), true, "Escape to Friends must leave the focus on the pin");
  });
  if (broken.length) throw new Error(broken.join("\n"));
}
