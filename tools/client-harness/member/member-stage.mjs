/* global window, MediaStreamTrack, RTCPeerConnection -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {installProbe} from "../../voice-it/lib/probe.mjs";
import {results} from "../lib/config.mjs";
import {closeSettings, openSettings, sessionOf} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "Three signed-in Vesktop windows hold a stage, and nobody is heard who may not speak";
// Twice the 95 seconds in which a gateway that has just started gives no seat, and a minute for an invitation.
export const limit = 600_000;
const tones = {"desktop": 440, "second desktop": 880, "third desktop": 1320};
export const operator = (host, options) => startMemberOperator(host, {...options, tones, extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const room = "fixture-hall", mute = 1n << 22n;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Every tone that came in during the last second, measured on the received tracks before any volume.
const heard = page => page.evaluate(known => {
  const now = window.voiceProbe.now();
  const tracks = window.voiceProbe.samples(now - 1250).filter(samples => samples.filter(({db}) => db > -50).length > samples.length / 2);
  return tracks.map(samples => known.find(hz => Math.abs(hz - samples.at(-1).hz) <= 15) ?? samples.at(-1).hz).sort((a, b) => a - b);
}, Object.values(tones));
// From this moment on, anything above the noise of an empty line counts, however short it is.
const since = (page, at) => page.evaluate(at => window.voiceProbe.samples(at).flat().filter(({db}) => db > -60).map(({at: time, hz, db}) => [time - at, hz, Math.round(db)]), at);
// How many voices still sent a packet after this moment. What a browser plays after the last one comes from its own buffer.
const arrived = (page, at) => page.evaluate(async at => {
  const open = window.voiceProbe.peers.filter(({connection}) => connection.connectionState !== "closed");
  const stats = (await Promise.all(open.map(async ({connection}) => [...(await connection.getStats()).values()]))).flat();
  const last = stats.filter(({type, kind, packetsReceived}) => type === "inbound-rtp" && kind === "audio" && packetsReceived > 0).map(({lastPacketReceivedTimestamp}) => lastPacketReceivedTimestamp);
  if (!last.length || last.some(time => typeof time !== "number")) throw new Error("This browser does not say when the last packet came");
  return {still: last.filter(time => time > at).length, latest: last.map(time => Math.round(time - at)).sort((a, b) => a - b)};
}, at);
const clock = page => page.evaluate(() => window.voiceProbe.now());
const live = page => page.evaluate(() => window.voiceProbe.live());

export async function run({operators: [host], openSecond, ...owner}) {
  let stage = "sign-in", state = () => "";
  try {
    await verify();
  } catch (error) {
    const line = /member-stage\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Stage, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.replaceAll("\n", " ").slice(0, 400)}. ${await state()}`, {cause: error});
  }

  async function verify() {
    await signIn({...owner, operator: host, actor: "alice"});
    const second = await openSecond(), third = await openSecond({via: "third desktop"});
    await signIn({...second, operator: host, actor: "bob"});
    const before = (await host.owner.directory()).members;
    const bobId = before.find(({id}) => id !== host.owner.memberId).id;
    await signIn({...third, operator: host, actor: "charlie"});
    const {members} = await host.owner.directory();
    const charlieId = members.find(({id}) => !before.some(known => known.id === id)).id;
    const names = Object.fromEntries(members.map(({id, name}) => [id, name]));

    const window_ = ({client, bridge: {via}}) => {
      const {page} = client, panel = page.getByRole("region", {name: "Intercord voice call"}), view = page.getByRole("region", {name: room + " (stage channel)"});
      const within = (place, name) => place.getByRole("button", {name, exact: true});
      const shown = async name => (await view.getByRole("region", {name, exact: true}).getByRole("listitem").allInnerTexts()).length;
      return {client, page, via, tone: tones[via], panel, view, shown,
        press: name => within(view, name).click(), button: name => within(view, name),
        shot: (name, place = page) => place.screenshot({path: join(results, `member-stage-${name}.png`), animations: "disabled"}),
        hears: (who, label, ms) => client.eventually(() => heard(page), who.map(({via}) => tones[via]).sort((a, b) => a - b), label, ms),
        microphone: (wanted, label, ms = 3000) => client.eventually(() => live(page), wanted, label, ms),
        seats: (speakers, audience, label) => client.eventually(async () => [await shown("Speakers"), await shown("Audience")], [speakers, audience], label)};
    };
    const alice = window_(owner), bob = window_(second), charlie = window_(third), all = [alice, bob, charlie];
    for (const {page} of all) await page.evaluate(installProbe);
    // What each window shows, and how the host answered the last steps.
    state = async () => {
      const panels = await Promise.all(all.map(async ({via, panel, shot}, index) => {
        await shot("failed-" + index).catch(() => {});
        return via + ": " + (await panel.innerText({timeout: 1000}).catch(() => "no panel")).replaceAll("\n", " ");
      }));
      return [...panels, ...host.received.filter(({path}) => path.includes("/voice-states/")).slice(-4).map(({via, status, body}) => `${via} ${status} ${body}`)].join("; ").slice(0, 1200);
    };

    stage = "make a stage";
    const dialog = await openSettings(alice.client, "Channels");
    await dialog.getByRole("button", {name: "Create channel or category", exact: true}).click();
    await dialog.locator("label", {hasText: /^Type/}).locator("select").selectOption("stage");
    await dialog.getByLabel("Name", {exact: true}).fill(room);
    await alice.shot("editor", dialog);
    await dialog.getByRole("button", {name: "Create channel", exact: true}).click();
    await dialog.getByText(`Created ${room}.`).waitFor();
    const {channels} = host.rememberDirectory(await host.owner.directory());
    const {id: channel, type} = channels.find(({name}) => name === room);
    assert.equal(type, "stage");
    await closeSettings(alice.client);

    stage = "join";
    async function enter(who) {
      await who.client.room(room).click();
      await who.panel.getByText("In the audience", {exact: true}).waitFor({timeout: 150_000});
    }
    for (const who of all) await enter(who);
    await bob.seats(0, 3, "Everybody begins in the audience");
    for (const who of all) assert.equal(await who.page.evaluate(() => window.voiceProbe.captures()), 0, "Nobody's microphone may open by joining");
    await bob.shot("audience");

    // Bob's own sign-in, past the app. Returns why the host ended it, or "ready".
    async function forced(who, seat) {
      const from = host.events.length, via = "stage check";
      const socket = host.socket("/v1/communities/" + acceptanceTarget.id + "/voice/live", {via, raw: [["authorization", sessionOf(host, who.via)]]});
      socket.addEventListener("open", () => socket.send(JSON.stringify({version: 1, seq: 1, type: "join", channel_id: channel, seat,
        muted: false, deafened: false, takeover: true, resume: false})));
      let answer;
      await who.client.eventually(() => {
        answer = host.events.slice(from).filter(event => event.via === via).map(({type, reason}) => reason ?? type)[0];
        return !!answer;
      }, true, "The host must answer a direct request");
      socket.close();
      return answer;
    }
    // A step past the app, with Discord's numbers as the app's last request had them.
    const steps = () => host.received.filter(({path}) => path.includes("/voice-states/"));
    async function direct(who, body, user = "@me") {
      const path = steps().at(-1).path.replace(/[^/]+$/, user);
      const number = JSON.parse(steps().at(-1).body).channel_id;
      return (await host.request("stage check", path, {method: "PATCH", headers: {authorization: sessionOf(host, who.via), "content-type": "application/json"},
        body: JSON.stringify({channel_id: number, ...body})})).status;
    }
    assert.equal(await forced(bob, "publish"), "denied", "The host must refuse a seat that speaks, whatever the app is");
    // That did not cost him his place.
    await bob.panel.getByText("In the audience", {exact: true}).waitFor();

    stage = "speak by right";
    await alice.press("Speak on Stage");
    await alice.panel.getByText("Speaking", {exact: true}).waitFor();
    for (const who of [bob, charlie]) await who.hears([alice], "The audience must hear Alice and nobody else");
    await alice.hears([], "Alice must hear nobody");
    await bob.seats(1, 2, "Alice must stand above");

    stage = "a request that is dismissed";
    await bob.press("Request to Speak");
    const bobName = names[bobId], charlieName = names[charlieId];
    await alice.button("Dismiss: " + bobName).waitFor();
    await alice.shot("request");
    assert.equal(await charlie.button("Invite to Speak: " + bobName).count(), 0, "Only a moderator may decide");
    assert.equal(await direct(charlie, {suppress: false}, "810000000000000002"), 403, "The host must refuse an invitation by somebody else");
    await alice.press("Dismiss: " + bobName);
    await bob.button("Request to Speak").waitFor();
    assert.deepEqual([await live(bob.page), await forced(bob, "publish")], [0, "denied"]);

    stage = "invitation";
    await bob.press("Request to Speak");
    await alice.press("Invite to Speak: " + bobName);
    await bob.button("Accept").waitFor();
    await bob.shot("invitation");
    await wait(3000);
    assert.deepEqual([await bob.page.evaluate(() => window.voiceProbe.captures()), await heard(alice.page)], [0, []], "An invitation must open nothing");
    assert.equal(await forced(bob, "publish"), "denied", "An invitation alone must not be enough for the host");

    stage = "accept";
    await bob.press("Accept");
    await bob.panel.getByText("Speaking", {exact: true}).waitFor();
    await alice.hears([bob], "Alice must hear Bob");
    await charlie.hears([alice, bob], "Charlie must hear both");
    await alice.seats(2, 1, "Both must stand above");
    await alice.shot("speakers");
    await charlie.shot("listener");

    // Bob's app as a changed one that closes neither the microphone nor the connection.
    const changed = on => bob.page.evaluate(on => {
      const real = window.realEnds ??= {stop: MediaStreamTrack.prototype.stop, close: RTCPeerConnection.prototype.close};
      MediaStreamTrack.prototype.stop = on ? () => {} : real.stop;
      RTCPeerConnection.prototype.close = on ? () => {} : real.close;
    }, on);
    // Sends somebody back and listens for ten seconds from the host's answer on.
    async function sendBack(name, label) {
      const from = steps().length, times = [];
      await alice.press("Move to Audience: " + name);
      await alice.client.eventually(() => steps().slice(from).map(({status}) => status), [204], label + ": the host must confirm the end");
      for (const who of [alice, charlie]) times.push([who, await clock(who.page)]);
      let gaps = 0;
      for (let second = 0; second < 10; second++) {
        await wait(1000);
        if (!(await heard(charlie.page)).includes(alice.tone)) gaps++;
      }
      for (const [who, at] of times) {
        const packets = await arrived(who.page, at);
        console.log(`     ${label}, last packet of each voice at ${who.via}, in ms after the host's answer: ${JSON.stringify(packets.latest)}`);
        // Alice hears nobody else, and Charlie goes on getting Alice.
        assert.equal(packets.still, who === alice ? 0 : 1, label + ": no packet of Bob may arrive after the host's answer");
        const late = (await since(who.page, at)).filter(([, hz]) => Math.abs(hz - bob.tone) <= 40);
        console.log(`     ${label}, heard by ${who.via} after the host's answer: ${JSON.stringify(late.slice(0, 5))}`);
        // The buffer plays out and fades. One measurement also looks back 85 ms.
        assert.ok(late.every(([, , db], index) => !index || db < late[index - 1][2]), label + ": what is left may only fade");
        assert.deepEqual(late.filter(([after]) => after > 750), [], label + ": nobody may hear Bob after his last packet has faded");
      }
      assert.equal(gaps, 0, label + ": Charlie must go on hearing Alice");
    }

    stage = "sent back";
    await sendBack(bobName, "Sent back");
    await bob.microphone(0, "Bob's microphone must be closed");
    await bob.panel.getByText("You’re in the audience now.").waitFor();
    await bob.shot("sent-back");
    await bob.hears([alice], "Bob must hear Alice again");
    assert.equal(await forced(bob, "publish"), "denied", "The permission must be gone");
    await bob.panel.getByText("In the audience", {exact: true}).waitFor();

    stage = "sent back with a changed app";
    await changed(true);
    await alice.press("Invite to Speak: " + bobName);
    await bob.press("Accept");
    await alice.hears([bob], "Alice must hear Bob again");
    await sendBack(bobName, "A changed app");
    assert.ok(await live(bob.page) > 0, "The changed app must have kept its microphone open, or this proves nothing");
    await changed(false);
    await bob.page.evaluate(() => { for (const {connection} of window.voiceProbe.peers) { for (const {track} of connection.getSenders()) track?.stop(); if (connection.connectionState !== "connected") connection.close(); } });

    stage = "an invitation that runs out";
    await alice.press("Invite to Speak: " + charlieName);
    await charlie.button("Accept").waitFor();
    const invited = Date.now();

    stage = "a moderator loses the right";
    const permit = (from, to) => host.owner.change({action: "permissions", id: channel, changes: [{type: "member", id: bobId,
      from: {allow: String(from), deny: "0"}, to: {allow: String(to), deny: "0"}}]}).then(({state}) => assert.equal(state, "saved"));
    await permit(0n, mute);
    await bob.button("Speak on Stage").waitFor({timeout: 30_000});
    await bob.press("Speak on Stage");
    for (const [who, others] of [[alice, [bob]], [charlie, [alice, bob]]]) await who.hears(others, "A moderator must be heard without an invitation");
    await permit(mute, 0n);
    await alice.hears([], "Whoever loses the right must not be heard any more", 8000);
    await bob.microphone(0, "The microphone must be closed after the right is lost");
    await bob.hears([alice], "They must go on listening");
    // The app reads its rights again after a notice from the host.
    await bob.button("Speak on Stage").waitFor({state: "hidden", timeout: 30_000});

    stage = "the end of the invitation";
    await charlie.button("Accept").waitFor({state: "hidden", timeout: 65_000});
    const lasted = Date.now() - invited;
    assert.ok(lasted > 50_000 && lasted < 70_000, `An invitation must last a minute, and it was ${lasted} ms`);
    assert.equal(await direct(charlie, {suppress: false}), 403, "The host must refuse an invitation that has run out");
    assert.equal(await forced(charlie, "publish"), "denied");

    stage = "a kicked moderator";
    await permit(0n, mute);
    await bob.button("Speak on Stage").waitFor({timeout: 30_000});
    await bob.press("Speak on Stage");
    await bob.panel.getByText("Speaking", {exact: true}).waitFor();
    await bob.press("Invite to Speak: " + charlieName);
    await charlie.button("Accept").waitFor();
    const {generation} = (await host.owner.directory()).members.find(({id}) => id === bobId);
    assert.deepEqual(await host.owner.moderate({kind: "kick", target: bobId, generation}, randomUUID()), {state: "done"});
    const kicked = await clock(alice.page);
    await charlie.button("Accept").waitFor({state: "hidden", timeout: 5000});
    await bob.microphone(0, "A kick must close the microphone");
    await wait(4000);
    assert.deepEqual((await since(alice.page, kicked)).filter(([after, hz]) => after > 750 && Math.abs(hz - bob.tone) <= 40), [], "Nobody may hear a kicked moderator");
    await charlie.hears([alice], "Alice speaks on");

    stage = "the host's restart";
    await alice.press("Invite to Speak: " + charlieName);
    await charlie.press("Accept");
    await alice.hears([charlie], "Alice must hear Charlie");
    await host.restart();
    for (const who of [alice, charlie]) await who.microphone(0, "After a restart no microphone may open by itself", 30_000);
    for (const who of [alice, charlie]) await who.panel.getByText("In the audience", {exact: true}).waitFor({timeout: 150_000});
    await wait(3000);
    for (const who of [alice, charlie]) assert.deepEqual([await heard(who.page), await live(who.page)], [[], 0], "Everybody must be back in the audience");
    await alice.seats(0, 2, "The stage must be empty");
    await alice.press("Speak on Stage");
    await charlie.hears([alice], "A click must bring Alice back");

    stage = "leave";
    await alice.press("Leave Quietly");
    await alice.panel.waitFor({state: "hidden"});
    await alice.microphone(0, "Leaving must close the microphone");
    await charlie.hears([], "Nobody is left on the stage");
    await charlie.press("Leave Quietly");
    await charlie.panel.waitFor({state: "hidden"});
  }
}
