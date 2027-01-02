/* global window, document -- evaluated in Vesktop */
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {installProbe} from "../../voice-it/lib/probe.mjs";
import {startMemberOperator} from "./operator.mjs";
import {approveSignIn, joinIfOffered, signIn} from "./sign-in.mjs";

export const title = "A camera and a screen run in a call of three Vesktop windows, and every end stops them";
export const limit = 420_000;
const tones = {"desktop": 440, "second desktop": 880, "third desktop": 1320};
export const operator = (host, options) => startMemberOperator(host, {...options, tones, extraPeople: [["charlie", {id: "810000000000000003", username: "charlie"}]]});

const room = "fixture-lounge", shared = "Fixture window", stream = 1n << 9n;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Keeps every capture and every connection that the page ever made. It must run before the first call.
function installRecord() {
  const record = window.pictureRecord = {asked: [], tracks: [], peers: []};
  for (const [name, kind] of [["getUserMedia", "camera"], ["getDisplayMedia", "screen"]]) {
    const ask = navigator.mediaDevices[name].bind(navigator.mediaDevices);
    navigator.mediaDevices[name] = async options => {
      if (options.video) record.asked.push(kind);
      const stream = await ask(options);
      if (options.video) record.tracks.push(...stream.getTracks().map(track => ({kind, track})));
      return stream;
    };
  }
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(...args) {
      super(...args);
      record.peers.push(this);
    }
  };
}

const asked = page => page.evaluate(() => window.pictureRecord.asked);
const live = page => page.evaluate(() => window.pictureRecord.tracks.filter(({track}) => track.readyState === "live").map(({kind}) => kind).sort());
const open = page => page.evaluate(() => window.pictureRecord.peers.filter(peer => peer.connectionState !== "closed").length);
// The port at the relay from which each picture that is sent reaches the voice service.
const ports = page => page.evaluate(async () => {
  const found = {};
  for (const peer of window.pictureRecord.peers) {
    if (peer.connectionState !== "connected") continue;
    const stats = [...(await peer.getStats()).values()], sent = stats.find(({type, kind}) => type === "outbound-rtp" && kind === "video");
    const transport = stats.find(({type}) => type === "transport"), pair = stats.find(({id}) => id === transport?.selectedCandidatePairId);
    const local = stats.find(({id}) => id === pair?.localCandidateId);
    if (sent && local) found[sent.contentType === "screenshare" ? "screen" : "camera"] = local.port;
  }
  return found;
});
// Every tone that came in during the last second, measured before any volume.
const heard = page => page.evaluate(known => {
  const now = window.voiceProbe.now();
  const tracks = window.voiceProbe.samples(now - 1250).filter(samples => samples.filter(({db}) => db > -50).length > samples.length / 2);
  return tracks.map(samples => known.find(hz => Math.abs(hz - samples.at(-1).hz) <= 15) ?? samples.at(-1).hz).sort((a, b) => a - b);
}, Object.values(tones));

export async function run({operators: [host], openSecond, ...owner}) {
  const programs = [];
  const program = (display, name, ...args) => {
    const child = spawn(name, args, {env: {...process.env, DISPLAY: display}, stdio: "ignore"});
    programs.push(child);
    return child;
  };
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-pictures\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Pictures, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.replaceAll("\n", " ").slice(0, 700)}`, {cause: error});
  } finally {
    for (const child of programs) child.kill("SIGKILL");
  }

  async function verify() {
    const look = ({client, session, bridge: {via}}) => {
      const {page} = client, panel = page.getByRole("region", {name: "Intercord voice call"});
      const press = name => panel.getByRole("button", {name, exact: true}).click();
      return {client, session, page, via, panel, press};
    };
    await signIn({...owner, operator: host, actor: "alice"});
    const second = await openSecond(), third = await openSecond({via: "third desktop"});
    await signIn({...second, operator: host, actor: "bob"});
    const bobId = (await host.owner.directory()).members.find(({id}) => id !== host.owner.memberId).id;
    await signIn({...third, operator: host, actor: "charlie"});
    // Alice owns the community, so nobody can take a right from her. Bob is the one who shares.
    const alice = look(owner), bob = look(second), charlie = look(third);
    for (const {page} of [alice, bob, charlie]) {
      await page.evaluate(installRecord);
      await page.evaluate(installProbe);
    }
    const {state, channel} = await host.owner.change({action: "create", channel: {name: room, type: "voice", parent: null}});
    assert.equal(state, "saved");
    const hears = (who, label) => who[0].client.eventually(() => heard(who[0].page), who.slice(1).map(({via}) => tones[via]).sort((a, b) => a - b), label);

    async function join(who) {
      await who.client.room(room).click();
      await who.panel.getByText("Voice Connected", {exact: true}).waitFor({timeout: 150_000});
    }
    stage = "join";
    for (const who of [alice, bob, charlie]) await join(who);
    await hears([alice, bob, charlie], "Alice must hear the two others");

    const picker = bob.page.getByText("Screen Share Picker");
    // Chromium lists only windows that a window manager knows. The text is random, so it needs all the bytes it can get.
    program(bob.session.display, "openbox");
    await wait(1500);
    program(bob.session.display, "xterm", "-T", shared, "-geometry", "150x45+20+20", "-e", "sh", "-c", "while :; do head -c 1500 /dev/urandom | od -An -tx1; sleep 0.05; done");
    async function choose() {
      const source = bob.page.locator(".vcd-screen-picker-screen-label", {hasText: shared});
      // The list is made when the picker opens.
      for (let tries = 0; tries < 8 && !await source.count(); tries++) {
        await bob.page.getByRole("button", {name: "Cancel", exact: true}).click();
        await picker.waitFor({state: "hidden"});
        await wait(1000);
        await bob.press("Share Your Screen");
        await picker.waitFor();
      }
      await source.click();
      await bob.page.getByRole("button", {name: "Go Live"}).click();
    }

    stage = "consent";
    await bob.press("Share Your Screen");
    await picker.waitFor();
    await bob.page.getByRole("button", {name: "Cancel", exact: true}).click();
    await bob.client.eventually(() => live(bob.page), [], "Cancelling must leave no track");
    assert.deepEqual([await asked(bob.page), await open(bob.page)], [["screen"], 1], "Cancelling must leave no connection");

    stage = "chosen camera";
    // As Discord's store has it after a restart: first a camera that is not plugged in, then the one that is.
    const chooseCamera = id => bob.page.evaluate(async id => {
      const store = window.Vencord.Webpack.Common.MediaEngineStore, settings = store.getSettings();
      const cameras = (await navigator.mediaDevices.enumerateDevices()).filter(({kind}) => kind === "videoinput");
      store.getSettings = () => ({...settings, videoDeviceId: id ?? cameras[0].deviceId});
      return [settings.videoDeviceId, cameras.length > 0];
    }, id);
    assert.deepEqual(await chooseCamera("unplugged"), ["default", true]);
    await bob.press("Turn On Camera");
    await bob.panel.getByText("The camera that you chose in Discord wasn’t found").waitFor();
    assert.deepEqual([await asked(bob.page), await live(bob.page), await open(bob.page)], [["screen", "camera"], [], 1], "No other camera may open");
    await chooseCamera();

    async function share() {
      await bob.press("Turn On Camera");
      await bob.press("Share Your Screen");
      await picker.waitFor();
      await choose();
      await bob.client.eventually(async () => Object.keys(await ports(bob.page)).sort(), ["camera", "screen"], "Both must reach the voice service", 30_000);
      assert.deepEqual(await live(bob.page), ["camera", "screen"]);
      await alice.page.getByRole("button", {name: "Watch Stream"}).waitFor();
      return ports(bob.page);
    }
    // What came from these ports within `ms`.
    async function arrived(from, ms) {
      const before = await host.voice.received();
      await wait(ms);
      const after = await host.voice.received();
      return Object.fromEntries(Object.entries(from).map(([source, port]) =>
        [source, {packets: (after[port]?.packets ?? 0) - (before[port]?.packets ?? 0), bytes: (after[port]?.bytes ?? 0) - (before[port]?.bytes ?? 0)}]));
    }

    stage = "watch";
    let from = await share();
    assert.equal(await open(alice.page), 1, "Nobody gets a picture before the click");
    await alice.page.getByRole("button", {name: "Watch Stream"}).click();
    await alice.page.waitForFunction(() => document.querySelector(".ic-video-tile video")?.videoWidth > 0);

    stage = "quality";
    await wait(6000);
    const best = await arrived(from, 5000), times = await asked(bob.page);
    for (const [name, height] of [["Video Quality", "180"], ["Stream Quality", "480"]]) await bob.page.getByLabel(name).selectOption(height);
    await wait(4000);
    const lower = await arrived(from, 5000);
    const rates = Object.fromEntries(Object.keys(best).map(source => [source, [best, lower].map(({[source]: {bytes}}) => Math.round(bytes * 8 / 5000))]));
    console.log("     At the voice service, in kbit/s, best and lower: " + JSON.stringify(rates));
    for (const source of ["camera", "screen"]) assert.ok(lower[source].bytes > 0 && lower[source].bytes < best[source].bytes * 0.65, `The lower quality of the ${source} must take fewer bytes: ${JSON.stringify(rates)}`);
    assert.deepEqual([await asked(bob.page), await live(bob.page)], [times, ["camera", "screen"]], "Nobody may be asked again");
    assert.ok(await alice.page.evaluate(() => document.querySelector(".ic-video-tile video").videoHeight) <= 480);
    await bob.page.getByLabel("Stream Quality").selectOption("720");

    stage = "stopped";
    await bob.press("Stop Streaming");
    await alice.page.getByRole("figure", {name: /screen$/}).waitFor({state: "hidden"});
    await alice.client.eventually(() => open(alice.page), 1, "A stopped picture must end for its viewer");
    // The app takes a click sooner than this for a double one.
    await wait(600);
    await bob.press("Share Your Screen");
    await picker.waitFor();
    await choose();
    await alice.page.getByRole("button", {name: "Watch Stream"}).waitFor();
    await wait(3000);
    assert.equal(await open(alice.page), 1, "After a stopped picture the viewer has to click again");
    await alice.page.getByRole("button", {name: "Watch Stream"}).click();

    // In the page first, then what still reaches the voice service, and then the sound of the two others.
    async function over(name, page = true) {
      if (page) {
        await bob.client.eventually(() => live(bob.page), [], name + " must end every track", 3000);
        await bob.client.eventually(() => open(bob.page), name === "Losing the right" ? 1 : 0, name + " must close the connections", 3000);
      }
      await wait(1000);
      const late = await arrived(from, 4000);
      assert.deepEqual([late.camera.packets, late.screen.packets], [0, 0], name + " must leave nothing at the voice service");
      await alice.client.eventually(() => open(alice.page), 1, name + " must end the picture for its viewer");
    }
    async function others(name) {
      await hears([alice, charlie], name + ": Alice must go on hearing Charlie alone");
      await hears([charlie, alice], name + ": Charlie must go on hearing Alice alone");
    }
    async function back() {
      await bob.client.leaveThroughDiscord();
      await bob.client.pin().click();
      await approveSignIn({...second, operator: host, actor: "bob"});
      await joinIfOffered(bob.client, "bob");
      await join(bob);
      await hears([alice, bob, charlie], "Alice must hear Bob again");
      from = await share();
      await alice.page.getByRole("button", {name: "Watch Stream"}).click();
      const reached = await arrived(from, 1000);
      assert.ok(reached.camera.packets > 0 && reached.screen.packets > 0, "Both must be running before they end");
    }

    stage = "lost right";
    from = await ports(bob.page);
    await host.deny(channel, "0", String(stream));
    await over("Losing the right");
    await hears([alice, bob, charlie], "Losing the right to share must not end the call");
    await bob.panel.getByText("You don’t have permission to share video in this channel.").waitFor();
    await host.deny(channel, String(stream), "0");
    await bob.client.eventually(() => bob.panel.getByRole("button", {name: "Turn On Camera"}).getAttribute("aria-disabled"), null, "The button must work again", 30_000);
    from = await share();

    stage = "sign-out";
    const button = name => bob.page.getByRole("button", {name, exact: true});
    await button("User Settings").click();
    await bob.page.getByText("Intercord", {exact: true}).click();
    await button("Sign out of Retro Games").click();
    await over("Signing out");
    await others("After signing out");
    await bob.page.keyboard.press("Escape");

    stage = "kick";
    await back();
    const {generation} = (await host.owner.directory()).members.find(({id}) => id === bobId);
    assert.deepEqual(await host.owner.moderate({kind: "kick", target: bobId, generation}, randomUUID()), {state: "done"});
    const kicked = await arrived(from, 1500);
    console.log("     Packets in the 1.5 seconds after the kick was confirmed: " + JSON.stringify(kicked));
    await over("A kick");
    await others("After a kick");

    stage = "closed window";
    await back();
    bob.session.leaving = true;
    await bob.page.close();
    await over("Closing the window", false);
    await others("After closing the window");
  }
}
