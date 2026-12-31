/* global document -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {crc32, deflateSync} from "node:zlib";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "The owner changes and removes the community's picture, seen in a second signed-in Vesktop profile";
export const limit = 240_000;
export const operator = (host, options) => startMemberOperator(host, {...options, pictures: true});

const base = "/v1/communities/" + acceptanceTarget.id, route = base + "/settings/icon";
const secret = "FIXTURE-GPS-52.0907N";
export const colors = {red: [200, 0, 0], green: [0, 160, 0], blue: [0, 0, 200], yellow: [200, 200, 0], purple: [140, 0, 200]};

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]), length = Buffer.alloc(4), sum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
};
function png(name, [width, height], [bits, color], rows, ...extra) {
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, bits, color, 0, 0, 0]);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  return {name, mimeType: "image/png", buffer: Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    ...extra, chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))])};
}

// Red edges around a middle square of the given color, and a text that says where it was taken.
export function photo(color, width = 640, height = 480) {
  const edge = (width - height) / 2, row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(x < edge || x >= width - edge ? colors.red : colors[color], 1 + x * 3);
  return png(color + ".png", [width, height], [8, 2], Buffer.concat(Array(height).fill(row)), chunk("tEXt", Buffer.from("Comment\0" + secret)));
}

// The name of a color above if the corners and the middle all have about that color, or what is there instead.
export async function colorOf(image) {
  if (!await image.count()) return "no picture";
  // The picture can go away after the count. The caller looks again, so do not wait for another one here.
  const points = await image.first().evaluate(async element => {
    await element.decode();
    const {naturalWidth: width, naturalHeight: height} = element;
    const canvas = Object.assign(document.createElement("canvas"), {width, height}), context = canvas.getContext("2d");
    context.drawImage(element, 0, 0);
    return [[1, 1], [width - 2, 1], [1, height - 2], [width - 2, height - 2], [width / 2, height / 2]].map(place => [...context.getImageData(...place, 1, 1).data.slice(0, 3)]);
  }, undefined, {timeout: 1000}).catch(() => []);
  return Object.keys(colors).find(name => points.length && points.every(point => point.every((value, index) => Math.abs(value - colors[name][index]) < 12)))
    ?? JSON.stringify(points);
}

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-icon\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Picture scenario, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n")[0]}`, {cause: error});
  }

  async function verify() {
    const second = await openSecond();
    await signIn({...first, operator: host, actor: "alice"});
    await signIn({...second, operator: host, actor: "bob"});
    const views = [first, second].map(({client, bridge}) => {
      const {page} = client, dialog = page.getByRole("dialog").filter({hasText: "Server settings"});
      const button = name => dialog.getByRole("button", {name, exact: true});
      // Playwright catches the file picker only while someone listens, and a key press can overtake the switch.
      page.on("filechooser", () => {});
      return {client, page, dialog, button,
        rail: page.locator(".ic-rail-icon img.ic-community-picture"), preview: dialog.locator(".ic-settings-picture img"),
        bar: dialog.getByRole("group", {name: "Unsaved changes"}),
        auth: () => host.received.findLast(row => row.via === bridge.via && row.path.split("?")[0] === base + "/directory" &&
          [200, 304].includes(row.status))?.headers.authorization,
        async settings() {
          await client.pin().click({button: "right"});
          await client.choose("Server Settings");
          await button("Upload Image").waitFor();
        },
        async close() {
          await page.keyboard.press("Escape");
          await dialog.waitFor({state: "hidden"});
        },
        async pick(file) {
          await button("Upload Image").focus();
          const chooser = page.waitForEvent("filechooser");
          await page.keyboard.press("Enter");
          await (await chooser).setFiles(file);
        }
      };
    });
    const [alice, bob] = views, puts = () => host.received.filter(row => row.path === route);
    const api = async (token, path, method = "GET", body, status = 200) => {
      const response = await host.request("picture assertion", base + path, {method,
        headers: {...token && {authorization: token}, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)});
      const answer = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
      return answer;
    };
    const current = async () => JSON.parse(await api(undefined, "")).communityIcon;
    const both = (color, label) => Promise.all(views.map(({client, rail}) => client.eventually(() => colorOf(rail), color, label)));

    stage = "nothing before Save";
    assert.deepEqual(await current(), {version: 1, hash: null, change: true});
    await both("no picture", "Both sidebars must begin with initials");
    await alice.settings();
    await alice.pick(photo("green"));
    await alice.client.eventually(() => colorOf(alice.preview), "green", "The preview must show the middle square");
    await alice.button("Reset").click();
    await alice.preview.waitFor({state: "hidden"});
    await alice.pick(photo("green"));
    await alice.preview.waitFor();
    assert.equal(puts().length, 0, "Choosing a picture must send nothing");

    stage = "upload";
    await alice.button("Save changes").focus();
    await alice.page.keyboard.press("Enter");
    await both("green", "Both sidebars must show the new picture");
    await alice.bar.waitFor({state: "hidden"});
    const [put] = puts(), sent = Buffer.from(JSON.parse(put.body).data, "base64");
    assert.equal(puts().length, 1);
    assert.equal(put.via, first.bridge.via);
    assert.deepEqual([sent.readUInt32BE(16), sent.readUInt32BE(20)], [480, 480], "Only the middle square may be sent");
    assert.ok(photo("green").buffer.includes(secret) && !sent.includes(secret) && !sent.includes("tEXt"), "The metadata must stay on the computer");
    const {hash} = await current(), stored = await api(undefined, "/icon/" + hash);
    assert.equal(createHash("sha256").update(stored).digest("hex").slice(0, 32), hash);
    for (const row of host.received.filter(({via, path}) => path.startsWith(base + "/icon/") && via !== "picture assertion")) {
      assert.ok(!row.raw.some(([name]) => ["authorization", "cookie", "referer"].includes(name.toLowerCase())), "Reading the picture must carry no credentials");
    }

    stage = "conflict";
    await alice.pick(photo("blue"));
    await alice.client.eventually(() => colorOf(alice.preview), "blue", "The next preview");
    const other = photo("red").buffer.toString("base64");
    const {icon} = JSON.parse(await api(alice.auth(), "/settings/icon", "PUT", {from: hash, request_id: randomUUID(), data: other}));
    await alice.dialog.getByText("The server icon was changed to:").waitFor();
    await alice.client.eventually(() => colorOf(alice.dialog.locator(".ic-settings-theirs img")), "red", "The newer picture must be shown");
    assert.equal(await colorOf(alice.preview), "blue", "The draft must stay");
    await alice.button("Save changes").click();
    await both("blue", "The draft must replace the newer picture once it is saved again");
    assert.equal(JSON.parse(puts().at(-1).body).from, icon);
    await api(undefined, "/icon/" + hash, "GET", undefined, 404);

    stage = "the old picture put back";
    const mine = (await current()).hash;
    await api(alice.auth(), "/settings/icon", "PUT", {from: mine, request_id: randomUUID(), data: other});
    await both("red", "Both sidebars must show the picture that was put back");
    await alice.client.eventually(() => colorOf(alice.preview), "red", "The page must show it too, not the one saved before");
    await alice.pick(photo("green"));
    await alice.client.eventually(() => colorOf(alice.preview), "green", "The picture after that");
    await alice.button("Save changes").click();
    await both("green", "The next save must replace it at once");
    assert.equal(JSON.parse(puts().at(-1).body).from, icon);
    await alice.bar.waitFor({state: "hidden"});

    stage = "huge sides";
    const side = 12_000, vast = png("vast.png", [side, side], [1, 0], Buffer.alloc((1 + side / 8) * side));
    assert.ok(vast.buffer.length < 100_000);
    await alice.pick(vast);
    await alice.dialog.getByText("This picture has too many pixels.").waitFor();
    assert.equal(await alice.bar.count(), 0);

    stage = "removal and audit log";
    await alice.button("Remove server icon").click();
    assert.equal(puts().length, 5);
    await alice.button("Save changes").click();
    await both("no picture", "Both sidebars must show initials again");
    assert.equal((await current()).hash, null);
    await alice.bar.waitFor({state: "hidden"});
    await alice.button("Audit Log").click();
    const entries = alice.dialog.locator(".ic-audit-head");
    await alice.client.eventually(() => entries.count().then(count => count >= 4), true, "The audit log must list the changes");
    for (const text of ["Removed the server icon", "Changed the server icon"]) {
      await entries.nth(text.startsWith("Removed") ? 0 : 1).click();
      await alice.dialog.getByText(text, {exact: true}).waitFor();
    }
    await alice.close();

    stage = "without the right";
    const change = {from: null, request_id: randomUUID(), data: other};
    await bob.client.pin().click({button: "right"});
    assert.ok(!(await bob.client.menuItems()).includes("Server Settings"));
    await bob.client.closeMenu();
    await api(bob.auth(), "/settings/icon", "PUT", change, 403);
    await api(undefined, "/settings/icon", "PUT", change, 401);
    const {role} = JSON.parse(await api(alice.auth(), "/role-settings", "POST",
      {name: "Fixture keeper", color: null, hoist: false, permissions: String(1 << 5), requestId: randomUUID()}));
    const {id, generation} = (await host.owner.directory()).members.find(member => member.id !== host.owner.memberId);
    const give = on => api(alice.auth(), "/role-settings/members/" + id, "PUT", {generation, role: role.id, give: on, requestId: randomUUID()});
    await give(true);
    await bob.client.eventually(async () => {
      await bob.client.pin().click({button: "right"});
      const items = await bob.client.menuItems();
      await bob.client.closeMenu();
      return items.includes("Server Settings");
    }, true, "The new role must open the settings");
    await bob.settings();
    await bob.pick(photo("green"));
    await bob.preview.waitFor();
    const before = puts().length;
    await give(false);
    await bob.button("Upload Image").waitFor({state: "hidden"});
    await bob.dialog.getByText("You can no longer change these settings.", {exact: true}).waitFor();
    assert.equal(puts().length, before, "Losing the right must send nothing");
    await api(bob.auth(), "/settings/icon", "PUT", change, 403);
    assert.equal((await current()).hash, null, "A refused change must store nothing");
  }
}
