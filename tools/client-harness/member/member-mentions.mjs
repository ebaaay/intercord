import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {results} from "../lib/config.mjs";
import {memberPicture} from "../lib/network.mjs";
import {api, sessionOf} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "Two signed-in members mention each other, a role and everyone, and one who left has a neutral name";
export const limit = 240_000;
const coralId = "810000000000000003";
export const operator = (host, options) => startMemberOperator(host, {...options,
  extraPeople: [["coral", {id: coralId, username: "coral.reef", global_name: "Coral", avatar: "fedcba9876543210fedcba9876543210"}]]});

const mentionEveryone = String(1 << 17);
const room = "arcade-fixture", starlight = "<@810000000000000001>", coral = `<@${coralId}>`;

export async function run({operators: [host], openSecond, ...first}) {
  const channel = host.second;
  const third = await host.openMember("coral");
  await host.post(channel, "The fixture owner opens the reef");
  // A new community lets everyone mention everyone. Here only the owner may.
  await host.deny(channel, "0", mentionEveryone);
  await signIn({...first, operator: host, actor: "alice"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "bob"});
  const owner = first.client, member = second.client;
  for (const client of [owner, member]) await client.openRoom(room);

  const {members} = await host.owner.directory();
  const bob = members.find(person => ![host.owner.memberId, third.memberId].includes(person.id));
  assert.ok(bob && members.length === 3, "The host must have the owner and two members");
  const direct = async (path, method, body) => {
    const response = await api(host, sessionOf(host, first.bridge.via), path, method, body), text = await response.text();
    assert.equal(response.status, 200, `${method} ${path} was refused`);
    return text && JSON.parse(text);
  };

  const list = client => client.page.getByRole("listbox", {name: /^Members/});
  const options = client => list(client).getByRole("option");
  const names = client => options(client).evaluateAll(rows => rows.map(row => row.querySelector("bdi").textContent));
  const draft = async client => (await client.composer.innerText()).replace(/[\s\ufeff]+/g, " ").trim();
  const pills = row => row.locator(".ic-mention").allInnerTexts();
  const highlighted = row => row.evaluate(node => !!node.querySelector('[class*="mentioned_"]'));
  const posts = () => host.received.filter(({method, path}) => method === "POST" && path.endsWith(`/channels/${channel}/messages`)).map(({body}) => JSON.parse(body));

  // The member picks the owner with the keyboard. They may not mention everyone here.
  await member.composer.click();
  await member.page.keyboard.type("Hello @star");
  await list(member).waitFor();
  assert.deepEqual(await names(member), ["Starlight"]);
  assert.equal(await member.composer.getAttribute("aria-activedescendant"), await options(member).first().getAttribute("id"));
  assert.equal(await member.composer.getAttribute("aria-expanded"), "true");
  await member.page.keyboard.press("Escape");
  await list(member).waitFor({state: "hidden"});
  assert.ok(await member.composer.isVisible(), "Escape must not close the community");
  await member.page.keyboard.press("Backspace");
  await list(member).waitFor();
  await member.page.keyboard.press("Tab");
  await member.eventually(() => draft(member), "Hello @Starlight", "Tab must insert the name");
  await member.page.keyboard.type("and @");
  await member.eventually(async () => (await names(member)).length, 3, "The next word must have its own suggestions");
  assert.deepEqual((await names(member)).toSorted(), members.map(({name}) => name).toSorted(), "Whoever may not mention everyone must be offered members only");
  await member.page.keyboard.type("everyone");
  await list(member).waitFor({state: "hidden"});

  // The draft stays through another channel.
  await member.room("general").click();
  await member.page.getByRole("log", {name: "Messages in general"}).waitFor();
  await member.room(room).click();
  await member.eventually(() => draft(member), "Hello @Starlight and @everyone", "The draft must keep its text");
  await member.composer.click();
  await member.page.keyboard.press("Enter");
  const hello = client => client.row("Hello @Starlight");
  await hello(owner).waitFor();
  assert.equal(posts().at(-1).content, `Hello ${starlight} and @everyone`);
  await owner.eventually(() => pills(hello(owner)), ["@Starlight"], "Only the member may be a pill");
  await owner.eventually(() => highlighted(hello(owner)), true, "The owner's row must be highlighted");
  assert.equal(await highlighted(hello(member)), false, "Nobody mentioned the member");
  console.log("member-mentions: a picked name arrived as a highlighted mention, and @everyone stayed text");

  // A role, everyone, somebody whose picture no row has shown, and code.
  const {role} = await direct("/role-settings", "POST", {name: "Reef Divers", color: "#3ba55d", hoist: false, permissions: "0", requestId: randomUUID()});
  host.rememberForumData(role.id);
  await direct("/role-settings/members/" + bob.id, "PUT", {generation: bob.generation, role: role.id, give: true, requestId: randomUUID()});
  const pictures = () => [first, second].flatMap(({session}) => session.answered)
    .filter(({url}) => memberPicture.test(url ?? "") && url.includes(coralId)).length;
  const before = pictures();
  await owner.composer.click();
  await owner.page.keyboard.type("@");
  await owner.eventually(async () => (await names(owner)).slice(3), ["@everyone", "@Reef Divers"], "The new role must be offered after the members");
  assert.equal((await names(owner)).length, 5);
  await owner.page.screenshot({path: join(results, "member-mentions-picker.png"), animations: "disabled"});
  assert.equal(pictures(), before, "The picker must not ask for a picture");
  await owner.page.keyboard.press("ArrowUp");
  await owner.page.keyboard.press("Enter");
  await owner.page.keyboard.type("meet @cor");
  await owner.eventually(() => names(owner), ["Coral"], "A name must find its member");
  await owner.page.keyboard.press("Enter");
  await owner.page.keyboard.type(`and \`${coral}\` @ever`);
  await owner.eventually(() => names(owner), ["@everyone"], "The owner may mention everyone");
  await owner.page.keyboard.press("Tab");
  await owner.page.keyboard.press("Enter");
  const meet = client => client.rows.filter({hasText: "meet @"}).filter({hasNotText: "An answer"});
  await meet(member).waitFor();
  assert.match(posts().at(-1).content, new RegExp(`^<@&\\d+> meet ${coral} and \`${coral}\` @everyone\\s*$`));
  await member.eventually(() => pills(meet(member)), ["@Reef Divers", "@Coral", "@everyone"], "Each mention must be a pill, and code must stay text");
  await member.eventually(() => highlighted(meet(member)), true, "Everyone and the role must highlight the row");
  assert.ok(await meet(member).locator("code").getByText(coral).isVisible());
  await member.page.screenshot({path: join(results, "member-mentions-row.png"), animations: "disabled"});
  console.log("member-mentions: a role, a member, everyone and code");

  // An edit shows the names and gives them back.
  await owner.action(meet(owner), "Edit Message");
  const edit = meet(owner).or(owner.page.locator(".ic-inline-edit")).locator("textarea").first();
  assert.match(await edit.inputValue(), /^@Reef Divers meet @Coral and `<@\d+>` @everyone/);
  await edit.press("End");
  await edit.pressSequentially("now");
  await edit.press("Enter");
  await edit.waitFor({state: "hidden"});
  await member.eventually(async () => /@everyone\s*now/.test(await meet(member).innerText()), true, "The edit must arrive");
  await member.eventually(() => pills(meet(member)), ["@Reef Divers", "@Coral", "@everyone"], "The edit must keep the mentions");
  const stored = (await host.messages(channel).history()).find(({content}) => content.includes("meet " + coral));
  assert.match(stored.content, /^<@&\d+> meet .*@everyone\s*now$/);

  // A reply with the switch off, and one with it on.
  const toggle = member.page.getByRole("switch", {name: "Mention Starlight"});
  for (const on of [false, true]) {
    await member.action(meet(member), "Reply");
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-checked"), "true", "Every reply starts with the mention on");
    if (!on) await toggle.press("Enter");
    await member.eventually(() => toggle.getAttribute("aria-checked"), String(on), "The switch must follow");
    await member.write("An answer " + on);
    const answer = owner.row("An answer " + on);
    await answer.waitFor();
    assert.equal(posts().at(-1).mentionAuthor, on);
    await owner.eventually(() => highlighted(answer), on, "The reply must mention the author only if the switch is on");
    assert.match(await answer.locator(".ic-quote").innerText(), /@Reef Divers meet @Coral/);
  }
  console.log("member-mentions: the edit kept the mentions and the reply switch decided");

  // The right comes to the member's open window.
  await host.deny(channel, mentionEveryone, "0");
  await member.composer.click();
  await member.page.keyboard.type("@ever");
  await member.eventually(() => names(member), ["@everyone"], "Whoever may mention everyone now must be offered it");
  for (let count = 0; count < 5; count++) await member.page.keyboard.press("Backspace");

  // Names in the pins and in the search results. Then the third member leaves.
  assert.equal(await host.messages(channel).pin(stored.id, true), "confirmed");
  await member.page.getByRole("button", {name: "Pinned Messages", exact: true}).click();
  await member.page.getByRole("dialog", {name: "Pinned Messages", exact: true}).getByText("@Reef Divers meet @Coral").waitFor();
  await member.page.keyboard.press("Escape");
  const field = member.page.locator(".ic-search input");
  await field.fill("meet in:arcade-fixture");
  await field.press("Enter");
  const found = member.page.getByRole("region", {name: "Search Results"});
  await found.getByText("@Reef Divers meet @Coral").waitFor();
  await found.getByRole("button", {name: "Close", exact: true}).click();
  const gone = (await host.owner.directory()).members.find(person => person.id === third.memberId);
  await direct("/moderation/kicks", "POST", {target: gone.id, target_generation: gone.generation, request_id: randomUUID()});
  await member.eventually(() => pills(meet(member)), ["@Reef Divers", "@Unknown member", "@everyone"], "Whoever left must have a neutral name");
  console.log("member-mentions: pins, search and a member who left");
}
