/* global document, getComputedStyle -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {audit} from "../scenarios/accessibility.mjs";
import {colorOf, photo} from "./member-icon.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn, staysSignedIn} from "./sign-in.mjs";

export const title = "Two signed-in members use stickers and the banner, also after the host crashed";
export const limit = 400_000;
export const operator = (host, options) => startMemberOperator(host, {...options, pictures: true, extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const base = "/v1/communities/" + acceptanceTarget.id, room = "arcade-fixture", secret = "FIXTURE-GPS-52.0907N";
const picture = (color, name, width = 480, height = 480) => ({...photo(color, width, height), name});
const gif = {name: "dance.gif", mimeType: "image/gif", buffer: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")};

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-stickers\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Stickers, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n").slice(0, 12).join(" | ")}`, {cause: error});
  }

  async function verify() {
    const channel = host.second;
    // Neither the names nor the description may reach Discord.
    host.rememberForumData("retro cat", "Retro cat", "A cat that waves");
    await host.post(channel, "The fixture owner opens the arcade");
    const second = await openSecond();
    const {scan, finish} = await audit(first.client);
    await signIn({...first, operator: host, actor: "alice"});
    await signIn({...second, operator: host, actor: "bob"});
    const charlie = await host.openMember("charlie");
    const views = [first, second].map(({client, bridge}) => {
      const {page} = client, dialog = page.getByRole("dialog").filter({hasText: "Server settings"});
      const button = name => dialog.getByRole("button", {name, exact: true});
      page.on("filechooser", () => {});
      const upload = async (opener, file) => {
        const chooser = page.waitForEvent("filechooser");
        await opener.click();
        await (await chooser).setFiles(file);
      };
      return {client, page, dialog, button, upload, bridge, via: bridge.via, faults: bridge.faults,
        status: dialog.locator(".ic-settings-status"),
        stickers: () => page.locator(".ic-history .ic-message-stickers img"),
        last: () => page.locator(".ic-history li").last(),
        banner: page.locator(".ic-banner img"), picker: page.getByRole("dialog", {name: "Sticker Picker"}),
        auth: () => host.received.findLast(row => row.via === bridge.via && row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization,
        async settings(section) {
          await client.pin().click({button: "right"});
          await client.choose("Server Settings");
          await dialog.waitFor();
          if (await button(section).count()) await button(section).click();
        },
        async close() {
          await page.keyboard.press("Escape");
          await dialog.waitFor({state: "hidden"});
        },
        async choose(query) {
          await page.getByRole("button", {name: "Open Sticker Picker"}).click();
          await page.keyboard.type(query);
          await page.keyboard.press("Enter");
        }
      };
    });
    const [alice, bob] = views;
    for (const {client} of views) await client.openRoom(room);
    const api = async (token, path, method = "GET", body, status = 200) => {
      const response = await host.request("sticker assertion", path, {method, headers: {authorization: token, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)});
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
      return text && JSON.parse(text);
    };
    const {memberDiscordApi, ...metadata} = await (await host.request("sticker assertion", base)).json();
    assert.deepEqual([metadata.memberStickers, metadata.memberBanner, metadata.memberMessageStickers], [{version: 1, change: true}, {version: 1, change: true}, {version: 1}]);
    const guild = "/api/v10/guilds/" + memberDiscordApi.guildId, stickers = guild + "/stickers";
    const names = async () => (await api(alice.auth(), stickers)).map(({name}) => name);
    const messages = async () => (await api(alice.auth(), `${base}/channels/${channel}/messages?with=stickers`)).messages.map(({content, stickers}) => [content.trim(), ...(stickers ?? []).map(({name}) => name)]);
    const both = (read, expected, label) => Promise.all(views.map(view => view.client.eventually(() => read(view), expected, label)));
    const shot = (view, name) => view.page.screenshot({path: join(results, `member-stickers-${name}.png`), animations: "disabled"});
    const focused = view => view.client.eventually(() => view.client.composer.evaluate(node => node.contains(document.activeElement)), true, "The focus must return to the message box");

    // Pixels between the name, or the top of a row without one, and the sticker.
    const gap = ({last}) => last().evaluate(row => {
      const name = [...row.querySelectorAll('.ic-message [class*="username_"]')].find(node => !node.closest(".ic-quote") && node.getBoundingClientRect().height);
      const above = name ? name.getBoundingClientRect().bottom : row.querySelector(".ic-message").getBoundingClientRect().top;
      const space = Math.round(row.querySelector(".ic-message-stickers").getBoundingClientRect().top - above);
      return (name ? "named " : "grouped ") + (space >= 0 && space <= 8 ? "close" : space);
    });

    stage = "without the right";
    await bob.client.pin().click({button: "right"});
    assert.ok(!(await bob.client.menuItems()).includes("Server Settings"), "A member without a right must find no settings");
    await bob.client.closeMenu();
    await api(bob.auth(), stickers, "POST", {name: "Sneaky"}, 403);
    await api(bob.auth(), guild, "PATCH", {banner: null}, 403);

    stage = "upload";
    await alice.settings("Stickers");
    await alice.dialog.getByText("Stickers — 5 slots available").waitFor();
    await scan("stickers page, empty", '[role="dialog"]');
    await alice.button("Upload Sticker").click();
    const form = alice.page.getByRole("dialog", {name: "Upload Sticker"}), within = name => form.getByRole("button", {name, exact: true});
    await alice.upload(within("Choose a picture"), gif);
    await form.getByText(/Animated pictures and GIFs can’t be used here/).first().waitFor();
    await alice.upload(within("Choose a picture"), picture("blue", "retro_cat.png"));
    await alice.client.eventually(() => colorOf(form.getByAltText("Sticker preview on dark theme")), "blue", "The dialog must show the picture");
    assert.equal(await form.getByRole("textbox", {name: "Sticker Name"}).inputValue(), "retro cat");
    const related = async word => {
      await within("Choose emoji").click();
      const choices = alice.page.getByRole("dialog", {name: "Choose emoji"});
      await choices.locator('[role="gridcell"] button').first().waitFor();
      await alice.page.keyboard.type(word);
      await choices.locator(`button[data-name="${word}"], [role="gridcell"] button`).first().waitFor();
      await alice.page.keyboard.press("Enter");
      await choices.waitFor({state: "hidden"});
    };
    await related("cat");
    await form.getByRole("textbox", {name: "Description"}).fill("A cat that waves");
    // It stands on top of the settings window.
    await scan("sticker dialog", '[role="dialog"]', '[role="dialog"]:has(.ic-sticker-form)');
    await shot(alice, "dialog");
    await within("Upload").click();
    await alice.status.getByText("Added “retro cat”.").waitFor();
    const uploads = () => host.received.filter(({via, method, path}) => via === alice.via && method === "POST" && path === stickers);
    assert.equal(uploads().length, 1, "A GIF must not be sent");
    assert.match(uploads()[0].headers["content-type"], /^multipart\/form-data; boundary=/);
    assert.ok(uploads()[0].body.includes("IHDR\0\0\x01@\0\0\x01@"), "The picture must be made small before the upload");
    assert.ok(photo("blue", 480, 480).buffer.includes(secret) && !uploads()[0].body.includes(secret), "The metadata must stay on the computer");

    stage = "a lost answer";
    alice.faults.dropAcknowledgements = 1;
    await alice.button("Upload Sticker").click();
    await alice.upload(within("Choose a picture"), picture("yellow", "Dog.png"));
    await related("dog");
    await within("Upload").click();
    await alice.status.getByText(/Couldn’t confirm the change to “Dog”/).waitFor();
    await alice.button("Edit Dog").waitFor();
    assert.deepEqual(await names(), ["retro cat", "Dog"], "The host must have it once");
    await alice.button("Edit retro cat").click();
    const change = alice.page.getByRole("dialog", {name: "Update Sticker"});
    await change.getByRole("textbox", {name: "Sticker Name"}).fill("Retro cat");
    await change.getByRole("button", {name: "Save", exact: true}).click();
    await alice.status.getByText("Saved “Retro cat”.").waitFor();
    // Discord's window fades out for a moment, and Axe would see two of them.
    await change.waitFor({state: "hidden"});
    await alice.client.eventually(() => colorOf(alice.dialog.locator(".ic-sticker-row img").first()), "blue", "The page must show the picture of the host");
    await scan("stickers page", '[role="dialog"]');
    await alice.dialog.screenshot({path: join(results, "member-stickers-page.png"), animations: "disabled"});
    await alice.close();

    stage = "send";
    await alice.client.composer.click();
    await alice.page.getByRole("button", {name: "Open Sticker Picker"}).click();
    await alice.client.eventually(() => colorOf(alice.picker.getByRole("button", {name: "Sticker, Retro cat, A cat that waves"}).locator("img")), "blue", "The picker must show the sticker");
    await scan("sticker picker", '[role="dialog"]');
    await shot(alice, "picker");
    await alice.picker.getByRole("button", {name: "Sticker, Retro cat, A cat that waves"}).click();
    await alice.picker.waitFor({state: "hidden"});
    await both(({last}) => colorOf(last().locator(".ic-message-stickers img")), "blue", "Both members must see the sticker");
    await focused(alice);
    assert.deepEqual((await messages()).at(-1), ["", "Retro cat"]);
    await both(gap, "grouped close", "A sticker alone must have no empty line above it");
    await both(({last}) => last().locator(".ic-message-stickers img").evaluate(node => [node.getBoundingClientRect().width, node.getBoundingClientRect().height, node.alt].join()), "160,160,Sticker, Retro cat, A cat that waves", "The sticker must have Discord's size and a text");

    stage = "with a text";
    await bob.client.composer.click();
    await bob.page.keyboard.type("Look at this");
    await bob.choose("dog");
    await bob.page.locator(".ic-sticker-draft img").waitFor();
    await shot(bob, "draft");
    await focused(bob);
    await bob.page.keyboard.press("Enter");
    await both(({last}) => colorOf(last().locator(".ic-message-stickers img")), "yellow", "Both members must see the second sticker");
    assert.deepEqual((await messages()).at(-1), ["Look at this", "Dog"]);

    stage = "exact retry";
    const before = (await messages()).length;
    bob.faults.dropAcknowledgements = 1;
    await bob.choose("cat");
    await bob.page.getByText("Couldn’t confirm delivery.").waitFor();
    await bob.page.getByRole("button", {name: "Retry", exact: true}).click();
    await bob.page.locator(".ic-sticker-draft").waitFor({state: "hidden"});
    assert.deepEqual([(await messages()).length, (await messages()).at(-1)], [before + 1, ["", "Retro cat"]], "The host must have it once");
    await both(({stickers}) => stickers().count(), 3, "Each window must show it once");

    stage = "reply";
    await bob.client.action(bob.last(), "Reply");
    await bob.page.keyboard.type("What a cat");
    await bob.page.keyboard.press("Enter");
    await both(({last}) => last().locator(".ic-quote").getByText("Click to see sticker").count(), 1, "A quote must say that there is a sticker");
    await shot(bob, "messages");

    stage = "search and pin";
    const field = bob.page.locator(".ic-search input");
    await field.fill("Retro");
    await field.press("Enter");
    const found = bob.page.getByRole("region", {name: "Search Results"});
    await bob.client.eventually(() => found.locator(".ic-message-stickers img").count(), 2, "The search must find the stickers by their name");
    await shot(bob, "search");
    await found.getByRole("button", {name: "Close", exact: true}).click();
    await alice.client.action(alice.page.locator(".ic-history li").filter({hasText: "Look at this"}), "More");
    await alice.client.choose("Pin Message");
    await alice.page.getByRole("dialog", {name: "Pin Message"}).getByRole("button", {name: "Pin", exact: true}).click();
    await bob.page.getByRole("button", {name: "Pinned Messages", exact: true}).click();
    await bob.client.eventually(() => colorOf(bob.page.getByRole("dialog", {name: "Pinned Messages"}).locator(".ic-message-stickers img")), "yellow", "A pin must show its sticker");
    await bob.page.keyboard.press("Escape");

    stage = "banner";
    for (let at = 0; at < 8; at++) assert.equal((await host.owner.change({action: "create", channel: {name: "shelf-" + at, parent: null, type: "text"}})).state, "saved");
    await alice.settings("Overview");
    await alice.upload(alice.button("Upload Banner"), picture("green", "wide.png", 960, 960));
    await alice.status.getByText("The new banner is ready. Save your changes to use it.").waitFor();
    assert.equal(host.received.filter(({method, path}) => method === "PATCH" && path === guild).filter(({via}) => via === alice.via).length, 0, "Nothing may be sent before Save");
    await scan("overview with a new banner", '[role="dialog"]');
    await alice.dialog.screenshot({path: join(results, "member-stickers-overview.png"), animations: "disabled"});
    await alice.button("Save changes").click();
    await alice.status.getByText("Saved.", {exact: true}).waitFor();
    await alice.close();
    await both(({banner}) => colorOf(banner), "green", "Both members must see the banner at once");
    const look = view => view.page.locator("[data-banner]").evaluate(node => {
      const image = node.querySelector(".ic-banner img").getBoundingClientRect(), list = document.querySelector(".ic-channel").getBoundingClientRect();
      const title = node.querySelector('[class*="name_"], h2, h1') ?? node, place = title.getBoundingClientRect();
      const top = document.elementFromPoint(place.left + 10, place.top + place.height / 2);
      return {color: getComputedStyle(title).color, height: image.height, below: list.top >= image.bottom, over: !!top?.closest("header")};
    });
    await both(async view => JSON.stringify(await look(view)), JSON.stringify({color: "rgb(255, 255, 255)", height: 130, below: true, over: true}), "The name must be white over the banner and the list below it");
    await scan("channel list with a banner");
    await shot(bob, "banner");
    // A low window, so that the list has to scroll.
    await bob.page.setViewportSize({width: 1400, height: 420});
    await bob.page.locator(".ic-channel").first().hover();
    await bob.page.mouse.wheel(0, 300);
    await bob.client.eventually(() => bob.page.locator(".ic-banner").evaluate(node => node.style.opacity), "0", "The banner must go up with the list");
    await shot(bob, "scrolled");
    await bob.page.mouse.wheel(0, -600);
    await bob.client.eventually(() => bob.page.locator(".ic-banner").evaluate(node => node.style.opacity), "1", "The banner must come back");
    await bob.page.setViewportSize({width: 1400, height: 900});

    stage = "after a crash";
    await staysSignedIn(host, views, () => host.crash(charlie.memberId));
    const loads = view => host.received.filter(({via, path, status}) => via === view.via && status === 200 && path.startsWith(base) && /\/(?:stickers\/\d+|banner\/[0-9a-f]+)$/.test(path)).map(({path}) => path);
    for (const view of views) {
      const once = loads(view);
      assert.equal(new Set(once).size, once.length, "A picture must load only once");
      assert.ok(once.length >= 3 && host.received.filter(({via, path}) => via === view.via && once.includes(path)).every(({headers}) => headers.authorization), "Every picture must come from the host, as the member");
    }
    await bob.client.leaveThroughDiscord();
    await bob.client.discordChannel();
    assert.equal(await bob.page.locator(".ic-banner, .ic-message-stickers").count(), 0, "Nothing of the community may stay in Discord");
    const earlier = loads(bob).length;
    await bob.client.pin().click();
    await bob.client.openRoom(room);
    await both(({banner}) => colorOf(banner), "green", "The banner must outlive the crash");
    await both(({stickers}) => colorOf(stickers().first()), "blue", "The stickers must outlive the crash");
    assert.ok(loads(bob).length > earlier, "A new visit must ask the host again");
    await alice.client.composer.click();
    await alice.choose("dog");
    await both(({last}) => colorOf(last().locator(".ic-message-stickers img")), "yellow", "A sticker must go out after the crash");
    await both(gap, "named close", "A sticker alone must come right below the name");
    await alice.client.action(alice.page.locator(".ic-history li").filter({hasText: "What a cat"}), "Reply");
    await alice.choose("dog");
    await both(({last}) => last().locator(".ic-quote").getByText("What a cat").count(), 1, "A sticker must go out as a reply");
    await both(gap, "named close", "A sticker alone in a reply must come right below the name");

    stage = "delete and remove";
    await alice.settings("Stickers");
    await alice.button("Remove Retro cat").click();
    await alice.page.getByRole("alertdialog", {name: "Delete Sticker"}).getByRole("button", {name: "Remove", exact: true}).click();
    await alice.status.getByText("Deleted “Retro cat”.").waitFor();
    await alice.button("Overview").click();
    await alice.button("Remove server banner").click();
    await alice.button("Save changes").click();
    await alice.status.getByText("Saved.", {exact: true}).waitFor();
    await alice.close();
    await both(({page}) => page.locator(".ic-history .ic-sticker-name").allInnerTexts().then(texts => texts.join()), ":Retro cat:,:Retro cat:", "A deleted sticker must show its name");
    await both(({banner}) => banner.count(), 0, "The banner must go for both");
    assert.deepEqual(await names(), ["Dog"]);
    await shot(bob, "deleted");

    stage = "kick";
    const {id, generation} = (await host.owner.directory()).members.find(member => member.id !== host.owner.memberId && member.id !== charlie.memberId);
    assert.deepEqual(await host.owner.moderate({kind: "kick", target: id, generation}, randomUUID()), {state: "done"});
    await bob.client.eventually(() => bob.page.locator(".ic-message-stickers, .ic-banner, .ic-composer").count(), 0, "Nothing may stay for a member who was kicked");
    await finish();
  }
}
