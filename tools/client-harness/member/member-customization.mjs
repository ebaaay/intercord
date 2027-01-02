// The acceptance run for customization and onboarding. What one page or route does alone is in
// member-expressions, member-stickers and member-onboarding. This one follows all of it through five members.
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {account} from "../lib/discord.mjs";
import {closeSettings, openSettings, sessionOf} from "./audit-log.mjs";
import {colorOf, photo} from "./member-icon.mjs";
import {startMemberOperator} from "./operator.mjs";
import {approveSignIn, signIn, staysSignedIn} from "./sign-in.mjs";

export const title = "Members with and without the rights customize a community, and one who joins later, comes back or lived through a crash sees the same";
export const limit = 600_000;
export const operator = (host, options) => startMemberOperator(host, {...options, pictures: true, extraPeople: [
  ["charlie", {id: "810000000000000003", username: "charlie"}], ["dave", {id: "810000000000000004", username: "dave"}],
  ["erin", {id: "810000000000000005", username: "erin"}], ["frank", {id: "810000000000000006", username: "frank"}]]});

const base = "/v1/communities/" + acceptanceTarget.id, room = "arcade-fixture";
const manageExpressions = String(1n << 30n), createExpressions = String(1n << 43n);
const defaults = ["general", "reef", "tide", "coral", "kelp", "shell", "lounge"], entry = "Channels & Roles";
const question = "What do you play?", answer = "Arcade games";
const picture = (color, name) => ({...photo(color, 480, 480), name});
const upload = color => "data:image/png;base64," + picture(color).buffer.toString("base64");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// As deepEqual, and a failure names only what differs.
const agree = (one, other, label) => {
  for (const key of new Set([...Object.keys(one), ...Object.keys(other)])) assert.deepEqual(one[key], other[key], `${label}: ${key}`);
};

function stickerForm(name, color) {
  const mark = "fixture-" + randomUUID(), field = (key, more = "") => `--${mark}\r\ncontent-disposition: form-data; name="${key}"${more}\r\n\r\n`;
  return {type: "multipart/form-data; boundary=" + mark, bytes: Buffer.concat([
    Buffer.from(`${field("name")}${name}\r\n${field("tags")}robot\r\n${field("file", '; filename="sticker.png"\r\ncontent-type: image/png')}`),
    picture(color).buffer, Buffer.from(`\r\n--${mark}--\r\n`)])};
}

// Every pixel of a picture on the page, its size there, and the file that the page has.
const drawn = image => image.first().evaluate(async element => {
  await element.decode();
  const {naturalWidth: width, naturalHeight: height} = element, place = element.getBoundingClientRect();
  const canvas = Object.assign(element.ownerDocument.createElement("canvas"), {width, height}), context = canvas.getContext("2d");
  context.drawImage(element, 0, 0);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", context.getImageData(0, 0, width, height).data));
  return {source: element.src, pixels: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""), size: [width, height], shown: [Math.round(place.width), Math.round(place.height)], alt: element.alt};
}, undefined, {timeout: 5000});

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in";
  const open = [];
  try {
    await verify();
  } catch (error) {
    for (const {page, actor} of open) await page.screenshot({path: join(results, `failed-${actor}.png`)}).catch(() => {});
    const line = /member-customization\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Customization, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n").slice(0, 12).join(" | ").slice(0, 1500)}`, {cause: error});
  }

  async function verify() {
    // None of these words may reach Discord.
    host.rememberForumData("ownerhelmet", "arcadefrog", "Owner badge", "Neon visor", "Fixture crest", "Fixture artist", "Fixture keeper", question);
    const change = async action => {
      for (;;) {
        const result = await host.owner.change(action);
        if (result.state !== "limited") return assert.equal(result.state, "saved", "The fixture must change " + action.action);
        await delay(result.seconds * 1000);
      }
    };
    for (const name of [...defaults.slice(1), "music"]) await change({action: "create", channel: {name, type: "text", parent: null}});

    function view(actor, screen) {
      const {client, bridge: {via}} = screen, {page} = client;
      const row = text => page.locator(".ic-history li").filter({hasText: text}).last();
      page.on("filechooser", () => {});
      const one = {actor, client, page, via, bridge: screen.bridge, screen, row,
        dialog: page.getByRole("dialog").filter({hasText: "Server settings"}),
        asked: page.locator(".ic-joining"),
        token: () => sessionOf(host, via),
        button: name => one.dialog.getByRole("button", {name, exact: true}),
        status: text => one.dialog.locator(".ic-settings-status").getByText(text, {exact: true}).waitFor(),
        pictures: () => ({banner: page.locator(".ic-banner img"), icon: row("I brought a frog").locator('.ic-message img[alt*="Fixture crest"]'),
          heading: page.locator('.ic-members [class*="membersGroup_"] img'), emoji: row("Meet").locator('img.ic-emoji[alt=":arcadefrog:"]'), sticker: row("Meet").locator(".ic-message-stickers img")}),
        async upload(opener, file) {
          const chooser = page.waitForEvent("filechooser");
          await opener.click();
          await (await chooser).setFiles(file);
        },
        async offersSettings() {
          await client.pin().click({button: "right"});
          const items = await client.menuItems();
          await client.closeMenu();
          return items.includes("Server Settings");
        },
        async showMembers() {
          const show = page.getByRole("button", {name: "Show Member List", exact: true});
          if (await show.isVisible()) await show.click();
        },
        async reopen() {
          await client.leaveThroughDiscord();
          await client.eventually(() => page.locator(".ic-community, .ic-banner").count(), 0, "The community must close");
          await client.pin().click();
          await client.openRoom(room);
          await one.showMembers();
        },
        shot: name => page.screenshot({path: join(results, `member-customization-${name}.png`), animations: "disabled"})
      };
      open.push(one);
      return one;
    }
    const a = view("alice", first), b = view("bob", await openSecond()), c = view("charlie", await openSecond({via: "third desktop"}));
    for (const {screen, actor} of [a, b, c]) await signIn({...screen, operator: host, actor});
    // Two members without a screen. The second one is there only to be kicked during the crash.
    const keeper = await host.openMember("dave");
    await keeper.directory();
    const d = {actor: "dave", via: "fixture owner", bearer: host.received.findLast(({via, path}) => via === "fixture owner" && path.split("?")[0].endsWith("/directory")).headers.authorization, token: () => d.bearer};
    const spare = await host.openMember("frank");

    // A direct request with the session of a member. Waits if the host says so, and never tries again otherwise.
    async function ask(who, method, path, body) {
      const form = body?.bytes instanceof Buffer;
      for (;;) {
        const response = await host.request("customization assertion", path, {method, headers: {...who && {authorization: who.token()}, ...body && {"content-type": form ? body.type : "application/json"}},
          body: form ? body.bytes : body && JSON.stringify(body)});
        const bytes = Buffer.from(await response.arrayBuffer());
        if (response.status !== 429) return {status: response.status, type: response.headers.get("content-type"), bytes, json: () => JSON.parse(bytes)};
        await delay(1000 * (Number(response.headers.get("retry-after")) || 1));
      }
    }
    async function good(who, method, path, body, status = 200) {
      const got = await ask(who, method, path, body);
      assert.equal(got.status, status, `${method} ${path} as ${who.actor} returned ${got.status}, expected ${status}`);
      return got.bytes.length ? got.json() : undefined;
    }
    const metadata = (await ask(undefined, "GET", base)).json(), guild = "/api/v10/guilds/" + metadata.memberDiscordApi.guildId;
    const emojis = guild + "/emojis", stickers = guild + "/stickers", questions = guild + "/onboarding";
    const both = (views, read, expected, label) => Promise.all(views.map(one => one.client.eventually(() => read(one), expected, `${label} (${one.actor})`)));
    const {members} = await host.owner.directory(), known = (await good(a, "GET", guild)).members;
    const person = discord => members.find(({id}) => id === known.find(({user}) => user.id === discord).user.intercord_id);
    const people = {bob: person(account.id), dave: person("810000000000000004")};
    const makeRole = async (name, permissions, hoist = false) => (await good(a, "POST", base + "/role-settings", {name, color: null, hoist, permissions, requestId: randomUUID()})).role.id;
    const give = ({id, generation}, role, on) => good(a, "PUT", base + "/role-settings/members/" + id, {generation, role, give: on, requestId: randomUUID()});

    stage = "the owner customizes";
    for (const {client} of [a, b, c]) await client.openRoom("general").catch(() => {});
    const crest = await makeRole("Fixture crest", "0", true), artist = await makeRole("Fixture artist", createExpressions), manager = await makeRole("Fixture keeper", manageExpressions);
    await give(people.bob, crest, true);
    await give(people.bob, artist, true);
    await give(people.dave, manager, true);
    await openSettings(a.client, "Overview");
    await a.upload(a.button("Upload Banner"), picture("green", "banner.png"));
    await a.status("The new banner is ready. Save your changes to use it.");
    await a.button("Save changes").click();
    await a.status("Saved.");
    await a.button("Roles").click();
    await a.button("Fixture crest").click();
    await a.upload(a.button("Choose Image"), picture("blue", "crest.png"));
    await a.button("Save changes").click();
    await a.status("Saved.");
    await closeSettings(a.client);
    const helmet = await good(a, "POST", emojis, {name: "ownerhelmet", image: upload("yellow")}, 201), badge = await good(a, "POST", stickers, stickerForm("Owner badge", "yellow"), 201);

    stage = "a member with the right to add";
    await b.client.eventually(b.offersSettings, true, "The right to add must open the settings");
    await openSettings(b.client, "Emoji");
    await b.button("Upload Emoji").waitFor();
    await b.dialog.getByRole("listitem").first().waitFor();
    await b.upload(b.button("Upload Emoji"), picture("purple", "arcadefrog.png"));
    await b.status("Added :arcadefrog:.");
    assert.deepEqual([await b.button("Remove :arcadefrog:").count(), await b.button("Remove :ownerhelmet:").count()], [1, 0], "Only one's own emoji may offer a change");
    const places = await b.dialog.locator(".ic-emoji-by").evaluateAll(all => all.map(one => Math.round(one.getBoundingClientRect().left)));
    assert.ok(places.length === 2 && places[0] === places[1], "Who added an emoji must stand in one column: " + places.join());
    await b.dialog.screenshot({path: join(results, "member-customization-emoji-page.png"), animations: "disabled"});
    await b.button("Stickers").click();
    await b.button("Upload Sticker").click();
    const form = b.page.getByRole("dialog", {name: "Upload Sticker"});
    await b.upload(form.getByRole("button", {name: "Choose a picture", exact: true}), picture("red", "Neon visor.png"));
    await form.getByRole("button", {name: "Choose emoji", exact: true}).click();
    const choices = b.page.getByRole("dialog", {name: "Choose emoji"});
    await choices.locator('[role="gridcell"] button').first().waitFor();
    await b.page.keyboard.type("robot");
    await choices.locator('button[data-name="robot"], [role="gridcell"] button').first().waitFor();
    await b.page.keyboard.press("Enter");
    await choices.waitFor({state: "hidden"});
    await form.getByRole("button", {name: "Upload", exact: true}).click();
    await b.status("Added “Neon visor”.");
    assert.deepEqual([await b.button("Remove Neon visor").count(), await b.button("Remove Owner badge").count(), await b.button("Edit Owner badge").count()], [1, 0, 0], "Only one's own sticker may offer a change");
    await b.dialog.screenshot({path: join(results, "member-customization-stickers-page.png"), animations: "disabled"});
    await closeSettings(b.client);
    const frog = (await good(a, "GET", emojis)).find(({name}) => name === "arcadefrog"), visor = (await good(a, "GET", stickers)).find(({name}) => name === "Neon visor");

    // The editor's page is in member-onboarding. Here one answer has the emoji that a member added.
    const snapshot = await good(a, "GET", guild), number = name => snapshot.channels.find(one => one.name === name).id;
    const setup = {enabled: true, default_channel_ids: defaults.map(number), prompts: [{title: question, type: 0, single_select: true, required: true, in_onboarding: true,
      options: [{title: answer, channel_ids: [number(room)], emoji_id: frog.id, emoji_name: frog.name}, {title: "Songs", channel_ids: [number("music")]}]}]};
    await good(a, "PUT", questions, setup);
    const roleNumber = snapshot.roles.find(({name}) => name === "Fixture crest").id, hashes = {banner: snapshot.banner, icon: snapshot.roles.find(({id}) => id === roleNumber).icon};
    assert.ok(hashes.banner && hashes.icon, "The guild must name the banner and the icon");

    stage = "without a right";
    // Everything but what a window writes by reading.
    const stored = async () => { const {read_states: _, ...rest} = await host.communityState(); return rest; };
    async function refused(who, attempts) {
      const before = await stored();
      for (const [method, path, body] of attempts) {
        const got = await ask(who, method, path, body);
        assert.equal(got.status, 403, `${method} ${path} as ${who.actor} returned ${got.status}, expected 403`);
      }
      agree(await stored(), before, `Nothing may be stored for ${who.actor}`);
    }
    const adding = [["POST", emojis, {name: "sneaky", image: upload("red")}], ["POST", stickers, stickerForm("Sneaky", "red")]];
    const touching = (emoji, sticker) => [["PATCH", `${emojis}/${emoji.id}`, {name: "sneaky"}], ["DELETE", `${emojis}/${emoji.id}`], ["PATCH", `${stickers}/${sticker.id}`, {name: "Sneaky"}], ["DELETE", `${stickers}/${sticker.id}`]];
    const branding = [["PATCH", guild, {banner: upload("red")}], ["PATCH", guild, {banner: null}], ["PATCH", `${guild}/roles/${roleNumber}`, {icon: upload("red")}], ["PATCH", `${guild}/roles/${roleNumber}`, {icon: null}],
      ["PATCH", `${guild}/roles/${roleNumber}`, {unicode_emoji: "🛡️"}], ["PUT", questions, {enabled: false}], ["PUT", questions, {...setup, default_channel_ids: defaults.slice(0, 6).map(number).concat(number("music"))}]];
    await c.client.openRoom(room).catch(() => {});
    assert.equal(await c.offersSettings(), false, "A member without a right must find no settings");
    for (const name of ["Open Emoji Picker", "Open Sticker Picker"]) {
      await c.page.getByRole("button", {name}).click();
      const picker = c.page.getByRole("dialog", {name: name.slice(5)});
      await picker.waitFor();
      assert.equal(await picker.getByRole("button", {name: /upload|add (?:emoji|sticker)/i}).count(), 0, "A picker must not offer to add one");
      await c.page.keyboard.press("Escape");
      await picker.waitFor({state: "hidden"});
    }
    await refused(c, [...adding, ...touching(frog, visor), ...branding]);
    await refused(b, [...touching(helmet, badge), ...branding]);
    // Managing is changing and removing what others added, and no more.
    await refused(d, [...adding, ...branding]);
    assert.equal((await good(d, "PATCH", `${emojis}/${helmet.id}`, {name: "helmet"})).name, "helmet");
    assert.equal((await good(d, "PATCH", `${stickers}/${badge.id}`, {name: "Badge"})).name, "Badge");
    await good(d, "DELETE", `${emojis}/${helmet.id}`, undefined, 204);
    await good(d, "DELETE", `${stickers}/${badge.id}`, undefined, 204);

    stage = "a message with both";
    for (const one of [a, b]) await one.client.openRoom(room).catch(() => {});
    await b.client.write("I brought a frog");
    await a.row("I brought a frog").waitFor();
    await a.client.composer.click();
    await a.page.keyboard.type("Meet :arcadefr");
    await a.page.getByRole("listbox", {name: /^Emoji/}).getByRole("option").first().waitFor();
    await a.page.keyboard.press("Tab");
    await a.page.getByRole("button", {name: "Open Sticker Picker"}).click();
    await a.page.keyboard.type("neon");
    await a.page.keyboard.press("Enter");
    await a.page.locator(".ic-sticker-draft img").waitFor();
    await a.page.keyboard.press("Enter");
    const kinds = {banner: "green", icon: "blue", heading: "blue", emoji: "purple", sticker: "red"};
    async function shows(views) {
      for (const one of views) await one.showMembers();
      await both(views, async one => Object.fromEntries(await Promise.all(Object.entries(one.pictures()).map(async ([kind, image]) => [kind, await colorOf(image)]))), kinds, "Every picture must be there, and the right one");
    }
    await shows([a, b, c]);
    const channel = number(room), files = {banner: `${base}/banner/${hashes.banner}`, icon: `${base}/role-icons/${crest}/${hashes.icon}`, emoji: `${base}/emojis/${frog.id}`, sticker: `${base}/stickers/${visor.id}`};
    files.heading = files.icon;
    const history = `/api/v10/channels/${channel}/messages`, page = `${base}/channels/${host.second}/messages?with=stickers`;
    const latest = (await good(b, "GET", history))[0];
    assert.deepEqual([latest.content.trim(), latest.sticker_items.map(({id, name}) => [id, name])], [`Meet <:arcadefrog:${frog.id}>`, [[visor.id, "Neon visor"]]], "The host must have both in one message");

    // What the host answers to each of them, and what each screen made of it.
    async function answers(everybody) {
      const found = [];
      for (const who of everybody) {
        const got = {};
        for (const [kind, path] of Object.entries(files)) {
          const {status, type, bytes} = await ask(who, "GET", path);
          got[kind] = [status, type, sha(bytes)];
        }
        got[history] = (await ask(who, "GET", history)).bytes.toString();
        // Beside the messages this page says what the reader may do in the channel.
        got[page] = JSON.stringify((await good(who, "GET", page)).messages);
        // Only whoever may add or change them learns who did.
        for (const path of [emojis, stickers]) got[path] = JSON.stringify((await good(who, "GET", path)).map(({user: _, ...rest}) => rest));
        found.push(got);
      }
      for (const [index, got] of found.entries()) agree(got, found[0], `The host must answer ${everybody[index].actor} as ${everybody[0].actor}`);
      assert.ok(Object.keys(files).every(kind => found[0][kind][0] === 200), "Every picture must be there");
      return found[0];
    }
    async function look(one) {
      const seen = {};
      for (const [kind, image] of Object.entries(one.pictures())) {
        const {source, ...rest} = await drawn(image);
        const [, type, data] = /^data:(image\/\w+);base64,(.+)$/.exec(source) ?? [];
        assert.ok(data, `The ${kind} must not have an address`);
        seen[kind] = {...rest, type, file: sha(Buffer.from(data, "base64"))};
      }
      for (const text of ["I brought a frog", "Meet"]) seen[text] = (await one.row(text).locator(".ic-message").innerText()).replace(/\s+/g, " ").trim();
      return seen;
    }
    async function same(views, host) {
      const seen = await Promise.all(views.map(look));
      for (const [index, one] of seen.entries()) agree(one, seen[0], `${views[index].actor} must see what ${views[0].actor} sees`);
      for (const kind of Object.keys(files)) assert.deepEqual([200, seen[0][kind].type, seen[0][kind].file], host[kind], `The ${kind} on the screen must be the host's`);
      return seen[0];
    }
    const loads = one => host.received.filter(({via, path, status}) => via === one.via && status === 200 && Object.values(files).includes(path));
    const fromHost = one => assert.deepEqual([...new Set(loads(one).filter(({headers}) => headers.authorization).map(({path}) => path))].toSorted(), [...new Set(Object.values(files))].toSorted(), one.actor + " must have asked this host for every picture");

    stage = "a member who joins now";
    const e = view("erin", await openSecond({via: "fourth desktop"}));
    await e.client.discordChannel();
    const listed = (expected, label) => e.client.eventually(async () => (await e.client.rooms()).map(text => text.split("\n")[0]).toSorted(), expected.toSorted(), label);
    const joins = async () => {
      await e.client.pin().click();
      await approveSignIn({...e.screen, operator: host, actor: "erin", index: 0});
      await e.page.getByRole("button", {name: "Join community", exact: true}).click();
      await e.asked.getByRole("heading").getByText(question).waitFor();
      assert.equal(await e.page.locator(".ic-channel").count(), 0, "The questions come before the community");
      assert.equal(await e.asked.getByRole("radio", {checked: true}).count(), 0, "Nothing may be chosen yet");
      await e.client.eventually(() => colorOf(e.asked.locator("img.ic-emoji")), "purple", "The answer must show the community's emoji");
    };
    const finish = async () => {
      await e.asked.getByRole("radio", {name: answer}).check({force: true});
      await e.asked.getByRole("button", {name: "Next", exact: true}).click();
      await e.asked.getByRole("listitem").getByText("#" + room).waitFor();
      await e.asked.getByRole("button", {name: "Finish", exact: true}).click();
      await listed(chosen, "The list must have the default and the chosen channels");
    };
    const chosen = [entry, ...defaults, room], everything = [entry, ...defaults, room, "music"];
    await joins();
    await e.shot("question");
    await finish();
    await both([b, c], async ({client}) => (await client.rooms()).map(text => text.split("\n")[0]).toSorted(), everything.toSorted(), "Members from before must keep every channel");
    await e.client.openRoom(room);
    await shows([b, e]);
    const everybody = [b, a, c, d, e], before = await answers(everybody), screen = await same([b, a, c, e], before);
    fromHost(b);
    fromHost(e);
    for (const path of Object.values(files)) assert.ok([401, 403].includes((await ask(undefined, "GET", path)).status), "A stranger must get no picture");
    await b.shot("before");
    await e.shot("new-member");

    stage = "a crash";
    const own = async () => (await ask(e, "GET", questions + "-responses")).bytes.toString(), wishes = await own();
    await staysSignedIn(host, [a, b, c, e], () => host.crash(spare.memberId));
    assert.equal(await own(), wishes, "The answers must outlive the crash");
    agree(await answers(everybody), before, "The host must answer as before the crash");
    for (const one of [a, b, c, e]) {
      const earlier = loads(one).length;
      await one.reopen();
      await one.client.eventually(() => loads(one).length > earlier, true, "A new visit must ask the host again");
    }
    await listed(chosen, "The chosen channels must outlive the crash");
    await shows([a, b, c, e]);
    agree(await same([b, a, c, e], before), screen, "Everybody must see what they saw before the crash");

    stage = "leaving and coming back";
    await e.client.pin().click({button: "right"});
    await e.client.choose("Leave Server");
    const confirm = e.page.getByRole("alertdialog").getByRole("button", {name: "Leave Server"});
    await confirm.waitFor();
    // The question takes no answer in its first half second.
    await delay(1000);
    await confirm.click();
    await e.page.getByRole("heading", {name: "Left community"}).waitFor();
    await confirm.waitFor({state: "hidden"});
    assert.equal(await e.page.locator(".ic-banner, .ic-message-stickers, .ic-emoji").count(), 0, "Nothing of the community may stay after leaving");
    await e.page.locator(".ic-membership").getByRole("button", {name: "Close", exact: true}).click();
    await joins();
    await finish();
    await e.client.openRoom(room);
    await shows([b, e]);
    agree(await answers([b, e]), before, "The host must answer as before");
    agree(await same([b, e], before), screen, "Whoever comes back must see the same");
    await e.shot("came-back");

    stage = "a right taken away";
    await openSettings(b.client, "Stickers");
    await b.button("Remove Neon visor").waitFor();
    await give(people.bob, artist, false);
    await refused(b, [...adding, ...touching(frog, visor)]);
    await b.dialog.getByText("You can no longer change these settings.", {exact: true}).waitFor();
    assert.equal(await b.button("Remove Neon visor").count(), 0, "The page must offer nothing any more");
    await b.shot("right-gone");
    await closeSettings(b.client);
    assert.equal(await b.offersSettings(), false, "The settings must go with the right");

    stage = "deleted";
    await good(d, "DELETE", `${emojis}/${frog.id}`, undefined, 204);
    await good(d, "DELETE", `${stickers}/${visor.id}`, undefined, 204);
    const left = async one => [await one.row("Meet").locator("img.ic-emoji, .ic-message-stickers img").count(), await one.row("Meet").locator('[id^="message-content-"]').first().innerText().then(text => text.trim(), () => ""),
      (await one.row("Meet").locator(".ic-sticker-name").allInnerTexts()).join()];
    const gone = [0, "Meet :arcadefrog:", ":Neon visor:"];
    await both([a, b, c, e], left, gone, "A deleted emoji and sticker must leave their names");
    await e.reopen();
    await both([b, e], left, gone, "Also for whoever opens the community later");
    for (const who of everybody) for (const kind of ["emoji", "sticker"]) assert.equal((await ask(who, "GET", files[kind])).status, 404, `The deleted ${kind} must be gone for ${who.actor}`);
    await b.shot("deleted");
    await e.shot("deleted-came-back");
    await e.page.locator(".ic-channel").filter({hasText: entry}).click();
    await e.page.getByRole("tab", {name: "Customize"}).waitFor();
    await e.page.getByText(answer, {exact: true}).waitFor();
    await e.shot("answers-after-deletion");
    await give(people.dave, manager, false);
    const more = await good(a, "POST", emojis, {name: "ownerhelmet", image: upload("yellow")}, 201);
    await refused(d, touching(more, visor).slice(0, 2));

    stage = "verify";
    const [code, report] = await host.verify();
    assert.ok(code === 0 && report.includes("No problems found."), "--verify must find no problem: " + report);
  }
}
