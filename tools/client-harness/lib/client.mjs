/* global document, location -- evaluated in the page */
import assert from "node:assert/strict";
import {channel, guild, thread} from "./discord.mjs";

const page = '[data-ic-slot="page"]';

// What a person can do in the client. Every wait has a condition, never a fixed delay.
export class Client {
  constructor(session, operators) {
    this.session = session;
    this.page = session.page;
    this.operators = operators;
    this.rows = this.page.locator(`${page} .ic-message`);
    this.lastRow = this.rows.last().getByRole("article");
    this.menu = this.page.getByRole("menu");
    this.composer = this.page.locator(`${page} [role="textbox"]`).last();
  }

  // Errors the plugin or Vencord logged. The runner adds them to a failure.
  errors() {
    const relevant = this.session.log.filter(line => !line.includes("Sentry successfully disabled") && (/^(?:pageerror|error): .*(?:unavailable|structure changed|threw an Error|VencordWeb)/s.test(line) ||
      /Patch by Intercord (?:had no effect|errored)/.test(line)));
    return [...new Set(relevant.map(line => line.split("\n")[0].replace(/ ?background[^;]*;(?: [\w-]+: [^;]+;)*/g, "").slice(0, 300)))];
  }

  async discordReady() {
    await this.page.locator(".ic-rail-icon").first().waitFor({timeout: 45_000});
  }

  // Waits for the invented Discord channel, so there is a conversation to return to.
  async discordChannel() {
    await this.discordReady();
    await this.page.locator(`${page} [role="textbox"][aria-label="Message #${channel.name}"]`).waitFor({timeout: 30_000});
    return this.discordView();
  }

  async openFriends() {
    await this.page.locator('[data-list-item-id="guildsnav___home"]').click();
    await this.page.getByRole("tab", {name: "Add Friend"}).waitFor();
    return this.discordView();
  }

  discordView() {
    return this.page.evaluate(selector => ({
      url: location.href, heading: document.querySelector(selector + " h1")?.innerText ?? "",
      composer: document.querySelector(selector + ' [role="textbox"]')?.getAttribute("aria-label") ?? "",
      community: document.querySelectorAll(".ic-message, .ic-channel").length
    }), page);
  }

  pin(index = 0) {
    return this.page.locator(`.ic-rail-icon[aria-label$=" · Intercord · ${this.operators[index].address}"]`);
  }

  async open(index = 0) {
    await this.pin(index).click();
    await this.rows.first().waitFor().catch(() => { throw new Error("The community did not open"); });
  }

  // Discord explains its keys once, after the first few Tabs, in a dialog that takes focus. Get it out of
  // the way before a scenario uses Tab.
  async dismissKeyboardHelp() {
    const okay = this.page.getByRole("button", {name: "Okay", exact: true});
    for (let count = 0; count < 24; count++) {
      await this.page.keyboard.press(count % 2 ? "Shift+Tab" : "Tab");
      if (!await okay.waitFor({timeout: 250}).then(() => true, () => false)) continue;
      await okay.press("Enter");
      return okay.waitFor({state: "hidden"});
    }
    throw new Error("Discord's keyboard help did not open");
  }

  // For a community whose bridge comes from member.mjs. The sign-in itself is not covered.
  async signIn(index = 0) {
    await this.pin(index).click();
    await this.page.getByRole("button", {name: "Sign in to join"}).click();
    await this.page.locator(".ic-channel").first().waitFor();
  }

  // A channel row may end with its number of mentions.
  room(name) {
    return this.page.locator(".ic-channel").filter({hasText: new RegExp(`^\\s*${name}\\s*(?:\\d+\\+?)?\\s*$`)});
  }

  async openRoom(name) {
    await this.room(name).click();
    await this.page.getByRole("log", {name: "Messages in " + name}).locator(".ic-message").first().waitFor();
  }

  async write(text) {
    await this.composer.click();
    await this.page.keyboard.type(text);
    await this.page.keyboard.press("Enter");
  }

  row(text) {
    return this.rows.filter({hasText: text});
  }

  async action(row, label) {
    await row.getByRole("article").hover();
    await row.getByRole("group").getByLabel(label, {exact: true}).click();
  }

  // Headless Chromium never hides a page by itself. The clients read these two values after the event.
  setHidden(hidden) {
    return this.page.evaluate(value => {
      Object.defineProperty(document, "hidden", {configurable: true, get: () => value});
      Object.defineProperty(document, "visibilityState", {configurable: true, get: () => value ? "hidden" : "visible"});
      document.dispatchEvent(new Event("visibilitychange", {bubbles: true}));
    }, hidden);
  }

  async leaveThroughDiscord() {
    await this.page.locator(`[data-list-item-id="guildsnav___${guild.id}"]`).click();
  }

  async menuItems() {
    await this.menu.waitFor();
    return (await this.menu.getByRole("menuitem").or(this.menu.getByRole("menuitemcheckbox")).allInnerTexts()).map(text => text.trim());
  }

  async choose(item) {
    await this.menu.getByRole("menuitem", {name: item, exact: true}).click();
    await this.menu.waitFor({state: "hidden"});
  }

  clipboard() {
    return this.page.evaluate(() => navigator.clipboard.readText());
  }

  // Discord names these states in its class names.
  async roomState(name) {
    const classes = await this.room(name).getAttribute("class");
    return {muted: /modeMuted/.test(classes), unread: /modeUnread/.test(classes)};
  }

  async rooms() {
    return (await this.page.locator(".ic-channel").allInnerTexts()).map(text => text.trim());
  }

  discordThread() {
    return this.page.locator(`[data-list-item-id="channels___${thread.id}"]`);
  }

  focusIsOnPin(index = 0) {
    return this.pin(index).evaluate(pin => pin === document.activeElement);
  }

  async closeMenu() {
    await this.page.keyboard.press("Escape");
    await this.menu.waitFor({state: "hidden"});
  }

  // Polls, because the client applies a change after the operator has answered.
  async eventually(read, expected, label, milliseconds = 15_000) {
    const deadline = Date.now() + milliseconds;
    for (;;) {
      const value = await read();
      try {
        return assert.deepEqual(value, expected, label);
      } catch {
        if (Date.now() > deadline) throw new Error(`${label}\nexpected ${JSON.stringify(expected)}\n     got ${JSON.stringify(value)}`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }

  async closed(before, label) {
    await this.eventually(() => this.discordView(), {...before, community: 0}, label);
  }
}
