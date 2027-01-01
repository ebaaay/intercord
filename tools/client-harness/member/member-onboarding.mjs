import assert from "node:assert/strict";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {results} from "../lib/config.mjs";
import {audit} from "../scenarios/accessibility.mjs";
import {startMemberOperator} from "./operator.mjs";
import {approveSignIn, signIn} from "./sign-in.mjs";

export const title = "An editor sets up onboarding, and a member who joins answers, chooses channels and is asked again after leaving";
export const limit = 300_000;
export const operator = startMemberOperator;

const base = "/v1/communities/" + acceptanceTarget.id;
const rooms = ["reef", "tide", "coral", "kelp", "shell"], defaults = ["general", ...rooms, "lounge"];
const question = "What do you play?", second = "What else do you like?";

export async function run({operators: [host], openSecond, ...first}) {
  let stage = "sign-in", bobPage;
  try {
    await verify();
  } catch (error) {
    await first.client.page.screenshot({path: join(results, "failed-alice.png")}).catch(() => {});
    await bobPage?.screenshot({path: join(results, "failed-bob.png")}).catch(() => {});
    const line = /member-onboarding\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Onboarding, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.split("\n").slice(0, 4).join(" ")}`, {cause: error});
  }

  async function verify() {
    const ids = {"arcade-fixture": host.second};
    // The host takes only some changes of channels at once, and says how long to wait.
    const change = async action => {
      for (;;) {
        const result = await host.owner.change(action);
        if (result.state !== "limited") return assert.equal(result.state, "saved", "The fixture must change " + action.action) ?? result.channel;
        await delay(result.seconds * 1000);
      }
    };
    for (const name of [...rooms, "lounge", "music", "wreck"]) {
      ids[name] = await change({action: "create", channel: {name, type: "text", parent: null}});
    }
    const hide = (name, on) => change({action: "permissions", id: ids[name], changes: [{type: "role", id: "everyone",
      from: {allow: "0", deny: on ? "0" : "1024"}, to: {allow: "0", deny: on ? "1024" : "0"}}]});
    const other = await openSecond();
    bobPage = other.client.page;
    const [axeAlice, axeBob] = [await audit(first.client), await audit(other.client)];
    await signIn({...first, operator: host, actor: "alice"});
    await signIn({...other, operator: host, actor: "bob"});
    const alice = first.client, bob = other.client;
    const requests = (method, path) => host.received.filter(row => row.via === other.bridge.via && row.method === method && row.path.endsWith(path));
    const auth = via => host.received.findLast(row => row.via === via && row.path.split("?")[0] === base + "/directory" && [200, 304].includes(row.status))?.headers.authorization;
    const shot = (client, name) => client.page.screenshot({path: join(results, `member-onboarding-${name}.png`), animations: "disabled"});
    const everything = ["general", "arcade-fixture", ...rooms, "lounge", "music", "wreck"];
    const entry = "Channels & Roles", asked = bob.page.locator(".ic-joining"), heading = asked.getByRole("heading");
    const browse = bob.page.locator(".ic-channel").filter({hasText: entry});
    const press = name => asked.getByRole("button", {name, exact: true}).click();
    const listed = (expected, label) => bob.eventually(async () => (await bob.rooms()).map(text => text.split("\n")[0]).toSorted(), expected.toSorted(), label);

    stage = "setup";
    await bob.eventually(() => bob.rooms(), everything, "Without onboarding the list must show every channel");
    const dialog = alice.page.getByRole("dialog").filter({hasText: "Server settings"});
    const button = name => dialog.getByRole("button", {name, exact: true});
    const status = text => dialog.locator(".ic-settings-status").getByText(text).waitFor();
    const toggle = text => dialog.locator("label.vc-form-switch-wrapper").filter({hasText: text});
    const openPage = async () => {
      await alice.pin().click({button: "right"});
      await alice.choose("Server Settings");
      await button("Onboarding").click();
      await dialog.getByText("To enable Onboarding, you must meet these requirements.").waitFor();
    };
    const add = async (group, names) => {
      const box = dialog.getByRole("group", {name: group, exact: true});
      for (const name of names) {
        await box.getByRole("combobox").selectOption({label: "#" + name});
        await box.getByRole("button", {name: "Add Channels"}).click();
        await box.getByRole("button", {name: "Remove #" + name}).waitFor();
      }
    };
    await openPage();
    await dialog.getByText("0 chosen, 7 missing").waitFor();
    assert.ok(await toggle("Enable Onboarding").locator("input").isDisabled(), "Onboarding needs channels first");
    await add("Default Channels", defaults);
    await dialog.getByText("7 text channels or forums").waitFor();

    stage = "questions";
    const write = async (title, answers) => {
      await button("Add a Question").click();
      await dialog.getByRole("textbox", {name: "Question", exact: true}).fill(title);
      for (const [at, {name, text, emoji, channels}] of answers.entries()) {
        if (at) await button("Add answer").click();
        await dialog.getByRole("textbox", {name: `Title of answer ${at + 1}`}).fill(name);
        if (text) await dialog.getByRole("textbox", {name: `Description of answer ${at + 1}`}).fill(text);
        if (emoji) {
          await button(`Choose the emoji of answer ${at + 1}`).click();
          const picker = alice.page.getByRole("dialog", {name: "Add Emoji"});
          await picker.locator('[role="gridcell"] button').first().waitFor();
          await alice.page.keyboard.type(emoji);
          await picker.locator(`button[data-name="${emoji}"], [role="gridcell"] button`).first().waitFor();
          await alice.page.keyboard.press("Enter");
          await button(`Remove the emoji of answer ${at + 1}`).waitFor();
        }
        await add(`Channels of answer ${at + 1}`, channels);
      }
    };
    await write(question, [{name: "Arcade games", text: "Coin-op and pinball", emoji: "joystick", channels: ["arcade-fixture"]}, {name: "Nothing", channels: ["reef"]}]);
    await toggle("Allow multiple answers").click();
    await toggle("New members can’t finish without an answer.").click();
    await axeAlice.scan("question editor", '[role="dialog"]');
    await dialog.screenshot({path: join(results, "member-onboarding-question.png"), animations: "disabled"});
    await button("Back to Onboarding Settings").click();
    await write(second, [{name: "Music", channels: ["music"]}]);
    await button("Back to Onboarding Settings").click();
    await button("Preview").click();
    const preview = alice.page.getByRole("dialog").filter({has: alice.page.locator(".ic-joining")});
    await preview.getByText(question).waitFor();
    await preview.screenshot({path: join(results, "member-onboarding-preview.png"), animations: "disabled"});
    await preview.locator(".ic-joining").getByRole("button", {name: "Close"}).click();
    await preview.waitFor({state: "hidden"});
    await toggle("Enable Onboarding").click();
    await button("Save changes").click();
    await status("Saved.");
    await axeAlice.scan("onboarding page", '[role="dialog"]');
    await dialog.screenshot({path: join(results, "member-onboarding-page.png"), animations: "disabled"});

    stage = "a member from before";
    await browse.waitFor();
    assert.equal(await asked.count(), 0, "A member from before must not be interrupted");
    await listed([entry, ...everything], "A member from before must keep every channel");

    stage = "a new member";
    const leave = async () => {
      await bob.pin().click({button: "right"});
      await bob.choose("Leave Server");
      const confirm = bob.page.getByRole("alertdialog").getByRole("button", {name: "Leave Server"});
      await confirm.waitFor();
      // The question takes no answer in its first half second.
      await delay(1000);
      await confirm.click();
      await bob.page.getByRole("heading", {name: "Left community"}).waitFor();
      await confirm.waitFor({state: "hidden"});
      await bob.page.locator(".ic-membership").getByRole("button", {name: "Close", exact: true}).click();
      await bob.pin().click();
      await approveSignIn({...other, operator: host, actor: "bob", index: 0});
      await bob.page.getByRole("button", {name: "Join community", exact: true}).click();
      await asked.waitFor();
    };
    await leave();
    await heading.getByText(question).waitFor();
    assert.equal(await heading.evaluate(node => node === node.ownerDocument.activeElement), true, "The question must have the focus");
    assert.equal(await bob.page.locator(".ic-channel").count(), 0, "The questions come before the community");
    await press("Next");
    await asked.getByText("This is a required question.").waitFor();
    // With the keyboard alone, as the radio buttons of a page work.
    await asked.getByRole("radio").first().focus();
    await bob.page.keyboard.press("Space");
    assert.equal(await asked.getByRole("radio", {name: /Arcade games/}).isChecked(), true);
    await axeBob.scan("question after joining");
    await shot(bob, "question-1");
    await bob.page.keyboard.press("Enter");
    await heading.getByText(second).waitFor();
    await press("Back");
    await heading.getByText(question).waitFor();
    assert.equal(await asked.getByRole("radio", {name: /Arcade games/}).isChecked(), true, "Going back must keep the answer");

    stage = "left and continued";
    await press("Next");
    await press("Skip for now");
    await listed([entry, ...defaults], "Whoever leaves the questions must see the default channels");
    await shot(bob, "left");
    const page = bob.page.locator(".ic-browse"), view = name => page.getByRole("button", {name: "View Channel: " + name}).click();
    await browse.click();
    await page.getByText(/You haven’t finished the questions for new members yet/).waitFor();
    const switches = await page.locator("label.vc-form-switch-wrapper input").all();
    assert.ok(switches.length > everything.length, "Every channel must have a switch");
    for (const one of switches) assert.ok(await one.isDisabled(), "A switch must wait for the answers");
    await axeBob.scan("browse channels before answering");
    await shot(bob, "waiting");
    await view("wreck");
    await bob.page.getByRole("log", {name: "Messages in wreck"}).waitFor();
    await listed([entry, ...defaults, "wreck"], "Whoever left the questions must be able to open every channel");
    const reopen = async () => {
      await bob.leaveThroughDiscord();
      await bob.eventually(() => bob.page.locator(".ic-community").count(), 0, "The community must close");
      await bob.pin().click();
    };
    await reopen();
    await heading.getByText(second).waitFor();
    await press("Skip for now");
    await listed([entry, ...defaults], "They can be left again");
    await browse.click();
    await page.getByRole("button", {name: "Continue", exact: true}).click();
    await heading.getByText(second).waitFor();
    await asked.getByRole("checkbox", {name: "Music"}).check({force: true});
    await press("Next");
    await asked.getByRole("listitem").getByText("#music").waitFor();
    await axeBob.scan("chosen channels");
    await shot(bob, "channels");
    other.bridge.faults.dropAcknowledgements = 1;
    await press("Finish");
    const chosen = [entry, ...defaults, "arcade-fixture", "music"];
    await listed(chosen, "The list must have the default and the chosen channels");
    await bob.page.getByRole("log", {name: "Messages in general"}).waitFor();
    assert.equal(requests("PUT", "/onboarding-responses").length, 1, "After a lost answer the client must look, and not ask again");
    await shot(bob, "answered");

    stage = "browse";
    await browse.click();
    await bob.page.getByRole("tab", {name: "Customize"}).waitFor();
    await axeBob.scan("customize");
    await shot(bob, "customize");
    await bob.page.getByRole("tab", {name: "Browse Channels"}).click();
    const follow = name => bob.page.locator(".ic-browse-channel label.vc-form-switch-wrapper").filter({hasText: new RegExp(`^${name}$`)});
    await follow("wreck").click();
    await listed([...chosen, "wreck"], "A channel that is switched on must appear");
    await follow("wreck").click();
    await listed(chosen, "A channel that is switched off must go");
    await axeBob.scan("browse channels");
    await shot(bob, "browse");
    await bob.page.locator("label.vc-form-switch-wrapper").filter({hasText: "Show All Channels"}).click();
    await listed([entry, ...everything], "Show All Channels must show them all");
    await bob.page.locator("label.vc-form-switch-wrapper").filter({hasText: "Show All Channels"}).click();
    await listed(chosen, "Without it the list must be as before");
    await view("wreck");
    await bob.page.getByRole("log", {name: "Messages in wreck"}).waitFor();
    await listed([...chosen, "wreck"], "An open channel must stand in the list");
    await bob.room("general").click();
    await listed(chosen, "It must go when another one opens");

    stage = "mention";
    const {members} = await host.owner.directory(), self = members.find(({id}) => id !== host.owner.memberId);
    await host.post(ids.wreck, "Nobody is meant here");
    await alice.page.waitForTimeout(1500);
    await listed(chosen, "A message alone must not bring the channel back");
    await host.post(ids.wreck, `<@${self.discordId}> come and see`);
    await listed([...chosen, "wreck"], "A mention must bring the channel into the list");
    await bob.openRoom("wreck");
    await bob.room("general").click();
    await listed(chosen, "After reading it the channel must go again");

    stage = "restart";
    const sent = requests("PUT", "/onboarding-responses").length;
    await axeBob.finish();
    await reopen();
    await listed(chosen, "The list must be the same when the community opens again");
    assert.equal(requests("PUT", "/onboarding-responses").length, sent, "Opening it must change nothing");

    stage = "a hidden channel";
    await hide("music", true);
    await listed(chosen.filter(name => name !== "music"), "A channel that is hidden must go from the list");
    await browse.click();
    await bob.page.getByRole("tab", {name: "Customize"}).waitFor();
    await bob.eventually(() => bob.page.getByText("Music", {exact: true}).count(), 0, "An answer without a visible channel must go");
    await hide("music", false);
    await listed(chosen, "It must be back when the member sees it again");
    await hide("reef", true);
    await listed(everything.filter(name => name !== "reef"), "With too few default channels every channel must be shown");
    await alice.eventually(() => dialog.getByText(/switched on but not in use/).count(), 1, "The editor must learn why");
    await dialog.screenshot({path: join(results, "member-onboarding-below.png"), animations: "disabled"});
    await hide("reef", false);
    await listed(chosen, "Once there are enough, the choice must count again");

    stage = "two editors";
    await button("Remove #reef").waitFor();
    await button("Remove #shell").click();
    const token = auth(first.bridge.via), {memberDiscordApi: {guildId}} = await (await host.request("onboarding assertion", base)).json();
    const api = async (method, body) => {
      const response = await host.request("onboarding assertion", `/api/v10/guilds/${guildId}/onboarding`, {method, headers: {authorization: token, ...body && {"content-type": "application/json"}}, body: body && JSON.stringify(body)});
      const text = await response.text();
      assert.equal(response.status, 200, `${method} onboarding returned ${response.status}`);
      return JSON.parse(text);
    };
    const {prompts} = await api("GET");
    assert.deepEqual(prompts.map(({title, required, single_select}) => [title, required, single_select]), [[question, true, true], [second, false, false]]);
    assert.equal(prompts[0].options[0].emoji.name, "🕹️");
    await api("PUT", {enabled: false});
    await status(/Someone else changed whether onboarding is on first/);
    assert.equal(await button("Remove #reef").count(), 1, "A channel that was hidden for a while must not get lost");
    await button("Reset").click();
    await api("PUT", {enabled: true});
    await browse.waitFor();

    stage = "coming back";
    await leave();
    await heading.getByText(question).waitFor();
    assert.equal(await asked.getByRole("radio", {checked: true}).count(), 0, "Nothing of the earlier membership may be left");
    await asked.getByRole("radio", {name: "Nothing"}).check({force: true});
    await press("Next");
    await press("Skip");
    await press("Finish");
    await listed([entry, ...defaults], "The new answers must decide the list");
    await alice.page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    await axeAlice.finish();
  }
}
