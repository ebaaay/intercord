/* global window -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {acceptanceTarget} from "../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import {installProbe} from "../../voice-it/lib/probe.mjs";
import {api, sessionOf} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn} from "./sign-in.mjs";

export const title = "Two signed-in Vesktop windows call each other through the real relay and voice service";
// The gateway gives no seat for its first 95 seconds.
export const limit = 360_000;
// What each window says into its microphone, by the name of its bridge.
const tones = {"desktop": 440, "second desktop": 880};
export const operator = (host, options) => startMemberOperator(host, {...options, tones});

const connect = 1n << 20n, speak = 1n << 21n;
const base = "/v1/communities/" + acceptanceTarget.id;
const room = "fixture-lounge", closed = "fixture-crew-room";

// What came in during the last second, measured on the received tracks before any volume: the tone if it played all the
// time and nothing else did, "silence", or a description of anything else.
const heard = page => page.evaluate(() => {
  const now = window.voiceProbe.now();
  const tracks = window.voiceProbe.samples(now - 1250).filter(samples => samples.some(({db}) => db > -70));
  if (!tracks.length) return "silence";
  const [samples] = tracks, {hz} = samples[0];
  const steady = tracks.length === 1 && samples.every((sample, index) => sample.db > -50 && sample.below >= 20 && Math.abs(sample.hz - hz) <= 15 &&
    (samples[index + 1]?.at ?? now) - sample.at <= 200) && samples.at(-1).at - samples[0].at >= 1000;
  return steady ? hz : tracks.map(samples => samples.at(-1)).map(sample => `${sample.hz} Hz at ${sample.db} dB, other sound ${sample.below} dB below`).join(" and ");
});

export async function run({operators: [host], openSecond, ...owner}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-voice\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Call, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.replaceAll("\n", " ").slice(0, 700)}`, {cause: error});
  }

  async function verify() {
    await signIn({...owner, operator: host, actor: "alice"});
    const second = await openSecond();
    await signIn({...second, operator: host, actor: "bob"});
    const window = ({client, bridge: {via}}) => {
      const {page} = client, panel = page.getByRole("region", {name: "Intercord voice call"});
      return {client, page, via, panel, press: name => panel.getByRole("button", {name, exact: true}).click(),
        people: () => page.getByRole("list", {name: "In " + room}).first().getByRole("listitem").allInnerTexts(),
        view: name => page.getByRole("region", {name: name + " (voice channel)"}),
        hears: (wanted, label, ms) => client.eventually(async () => {
          const sound = await heard(page);
          return Math.abs(sound - wanted) <= 15 ? wanted : sound;
        }, wanted, label, ms)};
    };
    const alice = window(owner), bob = window(second);
    for (const {page} of [alice, bob]) await page.evaluate(installProbe);

    stage = "rights";
    for (const name of [room, closed]) {
      const {state, channel} = await host.owner.change({action: "create", channel: {name, type: "voice", parent: null}});
      assert.equal(state, "saved", "The owner must be able to make a voice channel");
      if (name === closed) await host.deny(channel, "0", String(connect));
    }
    const {channels} = host.rememberDirectory(await host.owner.directory());
    const closedId = channels.find(({name}) => name === closed).id;
    // Nobody has changed a role here, so the calls below show what a new community allows.
    const {roles} = await (await api(host, sessionOf(host, alice.via), "/roles")).json();
    assert.equal(BigInt(roles.find(({id}) => id === "everyone").permissions) & (connect | speak), connect | speak);
    for (const {client} of [alice, bob]) for (const name of [room, closed]) await client.room(name).waitFor();

    stage = "join";
    for (const {client, panel} of [alice, bob]) {
      await client.room(room).click();
      await panel.getByText("The host of this community can hear the call.").waitFor();
    }
    for (const {panel} of [alice, bob]) await panel.getByText("Voice Connected", {exact: true}).waitFor({timeout: 150_000});

    stage = "joined muted";
    // Discord counts as muted here, because nobody has used its microphone since it started. So a call here starts muted
    // too, and says so.
    for (const {panel, hears, client, people} of [alice, bob]) {
      await panel.getByRole("button", {name: "Unmute", exact: true}).waitFor();
      await client.eventually(async () => (await people()).filter(text => text.includes(", muted")).length, 2, "The list must show that both are muted");
      await hears("silence", "Nobody may be heard before they unmute");
    }
    for (const {press} of [alice, bob]) await press("Unmute");

    stage = "sound";
    await alice.hears(tones[bob.via], "Alice must hear Bob's tone and nothing else");
    await bob.hears(tones[alice.via], "Bob must hear Alice's tone and nothing else");
    for (const {client, page, people} of [alice, bob]) {
      const {type, protocol, state} = await page.evaluate(() => window.voiceProbe.transport());
      assert.deepEqual({type, protocol, state}, {type: "relay", protocol: "udp", state: "connected"});
      await client.eventually(async () => (await people()).length, 2, "Both must be in the list below the channel");
    }

    stage = "a channel without the right";
    await bob.client.room(closed).click();
    await bob.view(closed).getByText("You don’t have permission to join this voice channel.").waitFor();
    assert.equal(await bob.view(closed).getByRole("button", {name: "Join Voice"}).count(), 0);
    // The screen is not what keeps Bob out. This asks the host with Bob's own sign-in, and only to listen.
    const from = host.events.length;
    const socket = host.socket(base + "/voice/live", {via: "voice check", raw: [["authorization", sessionOf(host, bob.via)]]});
    socket.addEventListener("open", () => socket.send(JSON.stringify({version: 1, seq: 1, type: "join", channel_id: closedId, seat: "listen",
      muted: false, deafened: false, takeover: true, resume: false})));
    const answer = () => host.events.slice(from).filter(({via}) => via === "voice check").map(({type, reason}) => [type, reason]);
    await bob.client.eventually(answer, [["closed", "denied"]], "The host must refuse a member without CONNECT");
    await bob.hears(tones[alice.via], "A refused join must not end the call that runs");
    await bob.client.room(room).click();

    stage = "mute";
    await bob.press("Mute");
    await alice.hears("silence", "Nobody may hear a muted member");
    await alice.client.eventually(async () => (await alice.people()).filter(text => text.includes(", muted")).length, 1, "The list must show who is muted");
    await bob.hears(tones[alice.via], "A muted member still hears the others");
    await bob.press("Unmute");
    await alice.hears(tones[bob.via], "Alice must hear Bob again");

    stage = "leave";
    await bob.press("Disconnect");
    await bob.panel.waitFor({state: "hidden"});
    await alice.client.eventually(async () => (await alice.people()).length, 1, "Whoever left must leave the list");
    for (const {hears} of [alice, bob]) await hears("silence", "No sound may be left after leaving");
    assert.equal(await bob.page.evaluate(() => window.voiceProbe.live()), 0, "Leaving must close the microphone");
    assert.equal(await alice.page.evaluate(() => window.voiceProbe.live()), 1, "Alice's microphone stays open in her call");
    // And it stays so. The tones play all the time.
    for (let second = 0; second < 4; second++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      assert.deepEqual([await heard(alice.page), await heard(bob.page)], ["silence", "silence"]);
    }
    await alice.press("Disconnect");
    await alice.panel.waitFor({state: "hidden"});
    assert.equal(await alice.page.evaluate(() => window.voiceProbe.live()), 0);
  }
}
