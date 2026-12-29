/* global document -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Use the community and return to Discord with just the keyboard";

export async function run({client}, room = "nintendo", readOnly = false) {
  const {page} = client;
  const press = key => page.keyboard.press(key);
  const focused = page.locator(":focus");
  const hasFocus = target => target.evaluateAll(nodes => {
    const active = document.activeElement;
    const descendant = active?.getAttribute("aria-activedescendant");
    return nodes.filter(node => node === active || (descendant && node.id === descendant && active.contains(node))).length;
  });
  const dialog = page.locator('[role="alertdialog"], .ic-member-popout');
  const visibleFocus = (nativeComposer = false) => page.evaluate(nativeComposer => {
    const active = document.activeElement;
    if (!active || active === document.body) return false;
    const descendant = document.getElementById(active.getAttribute("aria-activedescendant") ?? "");
    const node = active.contains(descendant) ? descendant : active;
    const control = node.closest(".ic-channel") ?? node;
    const visibility = {opacityProperty: true, visibilityProperty: true};
    if (!node.checkVisibility(visibility) || !control.checkVisibility(visibility)) return false;
    const {left, top, width, height} = control.getBoundingClientRect();
    const x = left + width / 2, y = top + height / 2;
    const view = document.defaultView;
    if (width <= 0 || height <= 0 || left < 0 || top < 0 || left + width > view.innerWidth || top + height > view.innerHeight) return false;
    // Hit testing handles pointer targets. An opaque pointer-events:none overlay can still obscure the ring.
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(control.contains(hit) || hit.contains(control))) return false;
    if (nativeComposer) {
      const style = view.getComputedStyle(active);
      const selection = document.getSelection();
      return {
        outline: style.outlineStyle === "none" ? "none" : style.outline,
        shadow: style.boxShadow,
        caret: style.caretColor,
        selection: selection?.isCollapsed && active.contains(selection.anchorNode)
      };
    }
    if (!active.matches(":focus-visible")) return 0;
    let outlines = 0;
    for (let layer = node; layer; layer = layer.parentElement) {
      const style = view.getComputedStyle(layer);
      if (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0 && style.outlineColor !== "rgba(0, 0, 0, 0)") outlines++;
    }
    if (outlines) return outlines;
    // Discord can draw the editor's focus ring as a shadow.
    const editor = node.closest(".ic-search, .ic-editor, .ic-native-editor");
    return [node, editor].some(layer => layer && view.getComputedStyle(layer).boxShadow !== "none") ? 1 : 0;
  }, nativeComposer);
  const visible = label => client.eventually(visibleFocus, 1, label + " must show exactly one focus ring in the active layer", 2500);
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
  for (let step = 0; step < 90 && !await hasFocus(client.composer); step++) await press("Tab");
  assert.equal(await hasFocus(client.composer), 1, "Tab must reach Discord's message box before entering Intercord");
  const beforeFocus = await visibleFocus(true);
  assert.ok(beforeFocus?.selection && beforeFocus.caret !== "rgba(0, 0, 0, 0)",
    "Discord's message box must show a caret before entering Intercord");
  const pin = client.pin();
  const rail = page.locator('[data-list-item-id^="guildsnav___"]').or(pin);
  // Before entering the server list, Tab can pass through browser chrome.
  for (let step = 0; step < 90 && !await hasFocus(rail); step++) await press("Shift+Tab");
  assert.equal(await hasFocus(rail), 1, "Shift+Tab must reach Discord's server list");
  const towardPin = await pin.evaluate(node => document.activeElement.compareDocumentPosition(node) &
    node.DOCUMENT_POSITION_FOLLOWING ? "ArrowDown" : "ArrowUp");
  for (let step = 0; step < 12 && !await hasFocus(pin); step++) await press(towardPin);
  await expectFocus(pin, "Intercord pin");
  assert.equal(await pin.evaluate(node => node.ownerDocument.defaultView.getComputedStyle(node).outlineOffset), "-3px",
    "The Intercord pin must draw its focus ring inside the icon");
  await press("Enter");
  await shown(client.room("general"), "The community");
  await expectFocus(pin, "Opening the community");
  const channels = page.locator(".ic-channel [data-list-item-id]");
  await seek(channels, "Tab", "Intercord channel list");
  await seek(client.room(room).locator("[data-list-item-id]"), "ArrowDown", "The " + room + " channel", 12);
  await press("Enter");
  await shown(page.getByRole("log", {name: "Messages in " + room}), "The selected channel");
  if (readOnly) {
    await client.rows.first().waitFor();
    await seek(articles.last(), "Tab", "Read-only transcript");
    const previous = articles.nth(await articles.count() - 2);
    await press("ArrowUp");
    await expectFocus(previous, "Moving to the previous read-only message");
    await press("ArrowDown");
    await expectFocus(articles.last(), "Moving back to the newest read-only message");
    await openMenu();
    assert.deepEqual(await client.menuItems(), ["Copy Text", "Copy Message ID"]);
    await press("Escape");
    await gone(client.menu, "Escape from the read-only message menu");
    await expectFocus(articles.last(), "Escape from the read-only message menu");
    return membersAndReturn();
  }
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
    const activeItem = () => client.menu.getAttribute("aria-activedescendant");
    for (let step = 0; step < 8 && !await hasFocus(item); step++) {
      const previous = await activeItem();
      await press("ArrowDown");
      await client.eventually(async () => await activeItem() !== previous, true,
        `The message menu must move toward ${name}`, 2500);
      await visible(name);
    }
    await expectFocus(item, name);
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
    // Discord's focused-message shortcut opens the same confirmation as the menu.
    await press("Backspace");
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

  await membersAndReturn();

  async function membersAndReturn() {
    await seek(toggle, "Shift+Tab", "Member list toggle");
    if (await member.first().isVisible()) {
      await press("Enter");
      await gone(member.first(), "The initially open member list");
      await expectFocus(toggle, "Closing the initially open member list");
    }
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
    await client.eventually(() => hasFocus(client.composer), 1, "Returning to Discord must focus its message box", 2500);
    await client.eventually(() => visibleFocus(true), beforeFocus,
      "Returning to Discord must restore its message box caret and focus appearance", 2500);
  }
}
