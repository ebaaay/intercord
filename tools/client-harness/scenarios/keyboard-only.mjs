/* global document, getComputedStyle -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Use the community and return to Discord with just the keyboard";

export async function run({client}, room = "nintendo") {
  const {page} = client;
  const press = key => page.keyboard.press(key);
  const focused = page.locator(":focus");
  const hasFocus = target => target.and(focused).count();
  const dialog = page.locator('[role="alertdialog"], .ic-member-popout');
  const visibleFocus = () => page.evaluate(() => {
    const node = document.activeElement;
    if (!node || node === document.body || !node.matches(":focus-visible") ||
        !node.checkVisibility({opacityProperty: true, visibilityProperty: true})) return false;
    if (node.matches(".ic-rail-icon") && getComputedStyle(node).outlineStyle === "none") return false;
    const popup = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')]
      .filter(layer => layer.getClientRects().length && getComputedStyle(layer).visibility === "visible").at(-1);
    if (popup && !popup.contains(node)) return false;
    const {left, top, width, height} = node.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return !!hit && node.contains(hit);
  });
  const visible = label => client.eventually(visibleFocus, true, label + " must keep focus visible in the active layer", 2500);
  async function expectFocus(target, label) {
    await client.eventually(() => hasFocus(target), 1, label + " must focus the expected control", 2500);
    await visible(label);
  }
  async function seek(target, key, label, limit = 40) {
    for (let step = 0; step < limit; step++) {
      if (await hasFocus(target)) return expectFocus(target, label);
      await press(key);
      await visible(label + " (" + key + ")");
    }
    assert.fail(label + " must be reachable with " + key);
  }
  const shown = (target, label) => target.waitFor().catch(() => { throw new Error(label + " must open"); });
  const gone = (target, label) => target.waitFor({state: "hidden"}).catch(() => { throw new Error(label + " must close"); });
  const articles = client.rows.getByRole("article");
  const post = text => client.row(text).getByRole("article");
  const toggle = page.getByRole("button", {name: /^(Show|Hide) Member List$/});
  const member = page.locator("[data-ic-member]");
  const popout = page.locator(".ic-member-popout");
  const own = "Sent with only keys";
  const reply = "Replied with only keys";
  const edited = "Edited with only keys";

  const before = await client.discordChannel();
  await client.dismissKeyboardHelp();
  const pin = client.pin();
  const rail = page.locator('[data-list-item-id^="guildsnav___"]').or(pin);
  await seek(rail, "Tab", "Discord server list");
  await seek(pin, "ArrowDown", "Intercord pin", 12);
  await press("Enter");
  await shown(client.room("general"), "The community");
  await expectFocus(pin, "Opening the community");
  const channels = page.locator(".ic-channel");
  await seek(channels, "Tab", "Intercord channel list");
  await seek(client.room(room), "ArrowDown", "The " + room + " channel", 12);
  await press("Enter");
  await shown(page.getByRole("log", {name: "Messages in " + room}), "The selected channel");
  await expectFocus(client.composer, "Switching channels");
  await page.keyboard.type(own);
  await visible("Typing a message");
  await press("Enter");
  await shown(post(own), "The sent message");
  await expectFocus(client.composer, "Sending a message");

  await seek(post(own), "Shift+Tab", "Newest message");
  const previous = articles.nth(await articles.count() - 2);
  await press("ArrowUp");
  await expectFocus(previous, "Moving to the previous message");
  await press("ArrowDown");
  await expectFocus(post(own), "Moving back to the newest message");

  async function openMenu() {
    await press("Shift+F10");
    await shown(client.menu, "Shift+F10 message menu");
    await visible("Opening the message menu");
  }
  async function choose(name) {
    await openMenu();
    const item = client.menu.getByRole("menuitem", {name, exact: true});
    await seek(item, "ArrowDown", name, 8);
    await press("Enter");
    await gone(client.menu, "The message menu");
  }
  await openMenu();
  await press("Escape");
  await gone(client.menu, "Escape from the message menu");
  await expectFocus(post(own), "Escape from the message menu");

  await choose("Reply");
  await expectFocus(client.composer, "Starting a reply");
  await page.keyboard.type(reply);
  await press("Enter");
  await shown(client.row(reply).locator(".ic-quote").getByText(own, {exact: true}), "The reply with its original message");
  await expectFocus(client.composer, "Sending a reply");
  await seek(post(reply), "Shift+Tab", "The reply row");
  const editor = page.locator(".ic-inline-edit textarea");
  await choose("Edit Message");
  await expectFocus(editor, "Starting an edit");
  await press("Escape");
  await gone(editor, "Escape from the edit");
  await expectFocus(post(reply), "Escape from the edit");
  await choose("Edit Message");
  await expectFocus(editor, "Reopening the edit");
  await press("Control+a");
  await page.keyboard.type(edited);
  await press("Enter");
  await shown(post(edited), "The edited message");
  await expectFocus(post(edited), "Saving the edit");

  const remove = async () => {
    await choose("Delete Message");
    await shown(dialog, "Delete confirmation");
    await visible("Opening the delete confirmation");
  };
  await remove();
  await press("Escape");
  await gone(dialog, "Escape from the delete confirmation");
  await expectFocus(post(edited), "Cancelling deletion");
  await remove();
  await seek(dialog.getByRole("button", {name: "Delete", exact: true}), "Tab", "Confirm Delete", 5);
  await press("Enter");
  await gone(post(edited), "The deleted message");
  await expectFocus(post(own), "Deleting the newest message");

  await seek(toggle, "Shift+Tab", "Member list toggle");
  await press("Enter");
  await shown(member.first(), "The member list");
  await expectFocus(toggle, "Showing the member list");
  await seek(member, "Tab", "Member row");
  const selected = page.locator("[data-ic-member=" + JSON.stringify(await member.and(focused).getAttribute("data-ic-member")) + "]");
  await press("Enter");
  await shown(popout, "The member popout");
  await visible("Opening the member popout");
  await press("Escape");
  await gone(popout, "Escape from the member popout");
  await expectFocus(selected, "Closing the member popout");
  await seek(toggle, "Shift+Tab", "Hide Member List");
  await press("Enter");
  await gone(member.first(), "The member list");
  await expectFocus(toggle, "Hiding the member list");
  await press("Escape");
  await client.closed(before, "Escape from the community");
  await expectFocus(client.composer, "Returning to Discord");
}
