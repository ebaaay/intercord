/* global document -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {colorOf, photo} from "./member-icon.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "Two signed-in members add, use, rename and delete custom emoji, and a role gets an icon";
export const limit = 300_000;
export const operator = (host, options) => startMemberOperator(host, {...options, pictures: true});

const base = "/v1/communities/" + acceptanceTarget.id, room = "arcade-fixture", secret = "FIXTURE-GPS-52.0907N";
const createExpressions = String(1n << 43n);
// One color without edges, and a text that says where it was taken.
const picture = (color, name) => ({...photo(color, 480, 480), name});
const gif = {name: "dance.gif", mimeType: "image/gif", buffer: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")};

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-expressions\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Custom emoji, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n").slice(0, 3).join(" ")}`, {cause: error});
  }

  async function verify() {
    const channel = host.second;
    await host.post(channel, "The fixture owner opens the arcade");
    const second = await openSecond();
    await signIn({...first, operator: host, actor: "alice"});
    await signIn({...second, operator: host, actor: "bob"});
    const views = [first, second].map(({client, bridge}) => {
      const {page} = client, dialog = page.getByRole("dialog").filter({hasText: "Server settings"});
      const button = name => dialog.getByRole("button", {name, exact: true});
      page.on("filechooser", () => {});
      return {client, page, dialog, button, via: bridge.via, faults: bridge.faults,
        status: dialog.locator(".ic-settings-status"),
        emoji: name => page.locator(`.ic-message img.ic-emoji[alt=":${name}:"]`),
        auth: () => host.received.findLast(row => row.via === bridge.via && row.path.split("?")[0] === base + "/directory" &&
          [200, 304].includes(row.status))?.headers.authorization,
        async offersSettings() {
          await client.pin().click({button: "right"});
          const items = await client.menuItems();
          await client.closeMenu();
          return items.includes("Server Settings");
        },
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
        async pick(label, file) {
          const chooser = page.waitForEvent("filechooser");
          await button(label).click();
          await (await chooser).setFiles(file);
        }
      };
    });
    const [alice, bob] = views;
    for (const {client} of views) await client.openRoom(room);
    const api = async (token, path, method = "GET", body, status = 200) => {
      const response = await host.request("expression assertion", path, {method,
        headers: {authorization: token, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)});
      const text = await response.text();
      assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
      return text && JSON.parse(text);
    };
    const {memberDiscordApi, memberEmoji, memberRoleIcons} = await (await host.request("expression assertion", base)).json();
    assert.deepEqual([memberEmoji, memberRoleIcons], [{version: 1, change: true}, {version: 1, change: true}]);
    const emojis = `/api/v10/guilds/${memberDiscordApi.guildId}/emojis`;
    const adds = () => host.received.filter(({via, method, path}) => via !== "expression assertion" && method === "POST" && path === emojis);
    const stored = async () => (await api(alice.auth(), emojis)).map(({name}) => name);
    const posts = async () => (await host.messages(channel).history()).map(({content}) => content);
    const both = (read, expected, label) => Promise.all(views.map(view => view.client.eventually(() => read(view), expected, label)));
    const makeRole = async (name, permissions) => (await api(alice.auth(), base + "/role-settings", "POST", {name, color: null, hoist: false, permissions, requestId: randomUUID()})).role.id;
    const {id, generation} = (await host.owner.directory()).members.find(member => member.id !== host.owner.memberId);
    const give = (role, on) => api(alice.auth(), base + "/role-settings/members/" + id, "PUT", {generation, role, give: on, requestId: randomUUID()});
    const upload = {name: "sneaky", image: "data:image/png;base64," + picture("red").buffer.toString("base64")};

    stage = "without the right";
    assert.equal(await bob.offersSettings(), false);
    await api(bob.auth(), emojis, "POST", upload, 403);
    const artist = await makeRole("Fixture artist", createExpressions);
    await give(artist, true);
    await bob.client.eventually(bob.offersSettings, true, "The right to add emoji must open the settings");

    stage = "upload";
    await bob.settings("Emoji");
    await bob.dialog.getByText("Emoji — 50 slots available").waitFor();
    await bob.pick("Upload Emoji", gif);
    await bob.status.getByText(/Animated pictures and GIFs can’t be used here/).waitFor();
    assert.equal(adds().length, 0, "A GIF must not be sent");
    await bob.pick("Upload Emoji", picture("green", "party frog.png"));
    await bob.status.getByText("Added :partyfrog:.").waitFor();
    await bob.dialog.getByText("Emoji — 49 slots available").waitFor();
    const row = bob.dialog.getByRole("listitem");
    await bob.client.eventually(() => colorOf(row.locator("img.ic-emoji")), "green", "The page must show the picture of the host");
    assert.match(await row.innerText(), /Uploaded By/);
    const sent = Buffer.from(JSON.parse(adds()[0].body).image.split(",")[1], "base64");
    assert.deepEqual([sent.readUInt32BE(16), sent.readUInt32BE(20)], [128, 128], "The picture must be made small before the upload");
    assert.ok(photo("green", 480, 480).buffer.includes(secret) && !sent.includes(secret), "The metadata must stay on the computer");
    await bob.dialog.screenshot({path: join(results, "member-expressions-page.png"), animations: "disabled"});

    stage = "a lost answer";
    bob.faults.dropAcknowledgements = 1;
    await bob.pick("Upload Emoji", picture("yellow", "coin.png"));
    await bob.status.getByText(/Couldn’t confirm the change to :coin:/).waitFor();
    await bob.dialog.getByRole("textbox", {name: "Name of :coin:"}).waitFor();
    assert.deepEqual(await stored(), ["partyfrog", "coin"], "The host must have it once");
    await bob.close();

    stage = "completion";
    await bob.client.composer.click();
    await bob.page.keyboard.type(":party");
    const options = bob.page.getByRole("listbox", {name: /^Emoji/}).getByRole("option");
    await options.first().waitFor();
    assert.deepEqual((await options.allInnerTexts()).map(text => text.trim()), [":partyfrog:"]);
    await bob.client.eventually(() => colorOf(options.locator("img")), "green", "The completion must show the picture");
    await bob.page.screenshot({path: join(results, "member-expressions-completion.png"), animations: "disabled"});
    await bob.page.keyboard.press("Tab");
    await bob.page.keyboard.press("Enter");
    await both(({emoji}) => colorOf(emoji("partyfrog")), "green", "Both members must see the picture");
    const [{id: frog}] = await api(alice.auth(), emojis);
    assert.equal((await posts()).at(-1).trim(), `<:partyfrog:${frog}>`, "The host must get Discord's form");
    await both(({emoji}) => emoji("partyfrog").evaluate(node => Math.round(node.getBoundingClientRect().height)), 48, "An emoji alone must be large");

    stage = "picker";
    await alice.client.composer.click();
    await alice.page.keyboard.type("Look ");
    await alice.page.getByRole("button", {name: "Open Emoji Picker"}).click();
    const picker = alice.page.getByRole("dialog", {name: "Emoji Picker"});
    // Discord's editor makes a Unicode emoji of ":coin:", so this one has a number there.
    await alice.client.eventually(() => colorOf(picker.getByRole("button", {name: ":coin~1:"}).locator("img")), "yellow", "The picker must show the community's emoji");
    await picker.locator('[role="gridcell"] button').first().waitFor();
    await alice.page.screenshot({path: join(results, "member-expressions-picker.png"), animations: "disabled"});
    await picker.getByRole("button", {name: ":coin~1:"}).click();
    await picker.waitFor({state: "hidden"});
    await alice.client.eventually(() => alice.client.composer.evaluate(node => node.contains(document.activeElement)), true, "The focus must return to the message box");
    await alice.page.keyboard.press("Enter");
    const [, {id: coin}] = await api(alice.auth(), emojis);
    await alice.client.eventually(async () => (await posts()).at(-1).trim(), `Look <:coin:${coin}>`, "The host must get the emoji's own name");
    await both(({emoji}) => colorOf(emoji("coin")), "yellow", "Both members must see the second emoji");
    assert.ok(await bob.emoji("coin").evaluate(node => node.getBoundingClientRect().height < 30), "Beside text an emoji must be small");

    stage = "rename";
    await alice.settings("Emoji");
    const name = alice.dialog.getByRole("textbox", {name: "Name of :partyfrog:"});
    await name.fill("prince");
    await alice.page.keyboard.press("Enter");
    await alice.status.getByText("Renamed :partyfrog: to :prince:.").waitFor();
    await bob.client.eventually(() => colorOf(bob.emoji("prince")), "green", "The other member must see the new name");
    await alice.close();

    stage = "a right taken away";
    await bob.settings("Emoji");
    await bob.button("Upload Emoji").waitFor();
    assert.equal(await bob.button("Delete :prince:").count(), 1, "Whoever added an emoji may delete it");
    await give(artist, false);
    await bob.dialog.getByText("You can no longer change these settings.", {exact: true}).waitFor();
    await bob.close();
    await api(bob.auth(), emojis, "POST", upload, 403);
    await api(bob.auth(), `${emojis}/${frog}`, "DELETE", undefined, 403);

    stage = "role icon";
    const crest = await makeRole("Fixture crest", "0");
    await give(crest, true);
    await alice.settings("Roles");
    await alice.button("Fixture crest").click();
    const roleId = (await api(alice.auth(), "/api/v10/guilds/" + memberDiscordApi.guildId)).roles.find(({name}) => name === "Fixture crest").id;
    const changes = () => host.received.filter(({via, method, path}) => via === alice.via && method === "PATCH" && (path.endsWith("/roles/" + roleId) || path.endsWith("/role-settings/" + crest)))
      .map(({path, status}) => [path.startsWith("/api/") ? "icon" : "role", status]);
    const now = () => colorOf(alice.dialog.locator(".ic-role-icon-now img"));
    const unsaved = alice.dialog.getByRole("group", {name: "Unsaved changes"});
    const grouped = alice.dialog.locator("label.vc-form-switch-wrapper").filter({hasText: "Display role members separately"});
    await alice.pick("Choose Image", picture("red", "other.png"));
    await alice.client.eventually(now, "red", "The page must show the chosen icon");
    await alice.button("Reset").click();
    await alice.button("Fixture crest").click();
    await alice.dialog.locator(".ic-role-icon-now").getByText("None").waitFor();
    await alice.pick("Choose Image", picture("blue", "crest.png"));
    await grouped.click();
    await alice.client.eventually(now, "blue", "The page must show the chosen icon");
    await unsaved.waitFor();
    assert.deepEqual(changes(), [], "Nothing may be sent before Save");
    await alice.dialog.screenshot({path: join(results, "member-expressions-role.png"), animations: "disabled"});
    await alice.button("Save changes").click();
    await alice.status.getByText("Saved.", {exact: true}).waitFor();
    assert.deepEqual(changes(), [["role", 200], ["icon", 200]], "One Save must send both, the icon last");
    for (const {page} of views) {
      const show = page.getByRole("button", {name: "Show Member List", exact: true});
      if (await show.isVisible()) await show.click();
    }
    const beside = ({page}) => page.locator('.ic-message img[alt*="Fixture crest"]').first();
    const heading = ({page}) => page.locator('.ic-members [class*="membersGroup_"] img');
    await both(view => colorOf(heading(view)), "blue", "Both members must see the icon at the role's heading");
    await both(({page}) => page.locator(`[data-ic-member="${id}"] img[alt*="Fixture crest"]`).count(), 0, "No icon may stand beside a name in the member list");
    await bob.page.screenshot({path: join(results, "member-expressions-rows.png"), animations: "disabled"});
    await both(view => colorOf(beside(view)), "blue", "Both members must see the icon beside the name in a message");
    await alice.button("Fixture crest").click();
    await alice.button("Choose emoji").click();
    const choices = alice.page.getByRole("dialog", {name: "Choose emoji"});
    await choices.locator('[role="gridcell"] button').first().waitFor();
    await alice.page.keyboard.type("shield");
    await choices.locator('button[data-name="shield"], [role="gridcell"] button').first().waitFor();
    await alice.page.keyboard.press("Enter");
    await alice.button("Save changes").click();
    await both(async view => /^(?:https:\/\/discord\.com)?\/assets\//.test(await heading(view).getAttribute("src").catch(() => "") ?? ""), true, "The emoji must replace the picture for both");
    await alice.button("Fixture crest").click();
    await alice.button("Remove role icon").click();
    await alice.button("Save changes").click();
    await both(view => heading(view).count(), 0, "The icon must go for both");
    await alice.close();

    stage = "delete";
    await alice.settings("Emoji");
    await alice.button("Delete :prince:").click();
    await alice.page.getByRole("alertdialog", {name: "Delete Emoji"}).getByRole("button", {name: "Remove", exact: true}).click();
    await alice.status.getByText("Deleted :prince:.").waitFor();
    await alice.close();
    await both(({page}) => page.locator(".ic-message").filter({hasText: ":partyfrog:"}).count(), 1, "A deleted emoji must show its name");
    await api(alice.auth(), `${base}/emojis/${frog}`, "GET", undefined, 404);
    assert.deepEqual(await stored(), ["coin"]);

    for (const view of views) {
      const loads = host.received.filter(({via, path}) => via === view.via && /\/(?:emojis\/\d+|role-icons\/.+)$/.test(path) && path.startsWith(base));
      assert.ok(loads.length >= 3 && loads.every(({headers}) => headers.authorization), "Every picture must come from the host, as the member");
      const once = loads.filter(({status}) => status === 200).map(({path}) => path);
      assert.equal(new Set(once).size, once.length, "A picture must load only once");
    }
  }
}
