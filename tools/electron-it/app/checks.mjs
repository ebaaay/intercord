import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
import {APP, OTHER} from "./hosts.mjs";

// The background of page.html. Video colour conversion shifts it by up to about 20.
const MARKER = [176, 48, 128];
export const SECOND_COLOUR = [40, 90, 200];

// How Chromium names each kind of refusal.
const NO_PERMISSION = "NotAllowedError", NO_HANDLER = "NotSupportedError", NO_SOURCE = "AbortError";

const granted = (outcome, kind) => assert.equal(outcome.kind, kind, `Expected a ${kind} track, got ${JSON.stringify(outcome)}`);
const refused = (outcome, name) => assert.equal(outcome.error, name, `Expected ${name}, got ${JSON.stringify(outcome)}`);
const shows = (colour, expected) => assert.ok(
  colour.every((value, i) => Math.abs(value - expected[i]) < 32), `Wrong picture: ${colour}, expected ${expected}`);
const ended = (states, count) => assert.deepEqual(states, Array(count).fill("ended"), "Every track must be ended");

// Check names are also listed in profiles.mjs. The runner compares the two exactly.
export function createChecks(bed) {
  const {standIn} = bed;
  const vesktop = bed.host === "vesktop";

  // Runs an action and requires that the host was asked exactly once, with this answer.
  async function asksHost(expected, action) {
    const from = bed.requests.length;
    const outcome = await action();
    assert.deepEqual(bed.requests.slice(from), [expected], "The host must get exactly one request");
    return outcome;
  }
  // Electron 45 gives screen capture its own permission. Before that it looks like an empty `media`.
  const screenRequest = allowed => bed.major >= 45
    ? {permission: "display-capture", allowed, types: ["video"]}
    : {permission: "media", allowed, types: []};

  // An unarmed screen request must get the host's own answer.
  async function reachesHost(ask, {frame = false, installed = true} = {}) {
    const allowed = vesktop ? !frame : bed.major < 45 || bed.adapted;
    const before = bed.hostPicks;
    const outcome = await asksHost(screenRequest(allowed), ask);
    if (vesktop && allowed) granted(outcome, "video");
    // The stand-in gives an empty answer where Electron alone would report a missing handler.
    else refused(outcome, !allowed ? NO_PERMISSION : installed ? NO_SOURCE : NO_HANDLER);
    assert.equal(bed.hostPicks, before + (vesktop && allowed ? 1 : 0), "Wrong number of calls to the host's handler");
  }
  // On Electron 45 the Discord-like host refuses before any display handler runs. Repeat the request
  // with a host that allows it, or a wrong display handler would stay hidden.
  async function reachesDisplayHandler(ask, options) {
    if (vesktop || bed.major < 45) return;
    bed.adapted = true;
    try {
      await reachesHost(ask, options);
    } finally {
      bed.adapted = false;
    }
  }

  // Arms a page, lets someone else ask, then proves that the page was still armed.
  // On a slow machine the click can expire in between. That attempt proves nothing, so try again.
  async function armedForPageOnly(page, ask, options) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const start = Date.now();
      await page.arm();
      await reachesHost(ask, options);
      const outcome = await page.act("raw");
      if (outcome.picker) return;
      assert.ok(Date.now() - start >= standIn.armedMs, "The page itself must still be armed");
    }
    throw new Error("Too slow: the armed click expired in every attempt");
  }

  // Opens a microphone, a camera and a screen capture, and proves all three are live first.
  async function openAll() {
    const page = await bed.open(APP);
    granted(await page.act("microphone"), "audio");
    granted(await page.act("camera"), "video");
    granted(await page.share(bed.WINDOW), "video");
    assert.deepEqual((await page.snapshot()).states, ["live", "live", "live"]);
    await bed.until(() => bed.target.webContents.isBeingCaptured(), "the test window to be captured");
    return page;
  }
  const released = () => bed.until(() => !bed.target.webContents.isBeingCaptured(), "Electron to release the capture");

  return {
    async "microphone allowed for the app"() {
      granted(await (await bed.open(APP)).act("microphone"), "audio");
    },
    async "camera allowed for the app"() {
      granted(await (await bed.open(APP)).act("camera"), "video");
    },
    async "microphone refused for another origin"() {
      refused(await (await bed.open(OTHER)).act("microphone"), NO_PERMISSION);
    },
    async "camera refused for another origin"() {
      refused(await (await bed.open(OTHER)).act("camera"), NO_PERMISSION);
    },
    async "unknown permission refused"() {
      assert.equal(await (await bed.open(APP)).run("bed.locate()"), "denied");
    },
    async "microphone refused for a frame of another origin"() {
      const ask = await (await bed.open(APP)).frame(OTHER);
      refused(await ask("getUserMedia", {audio: true}), NO_PERMISSION);
    },
    async "microphone refused for a frame of the app"() {
      const ask = await (await bed.open(APP)).frame(APP);
      refused(await ask("getUserMedia", {audio: true}), NO_PERMISSION);
    },
    async "screen refused without a handler"() {
      const page = await bed.open(APP, {bare: true});
      await reachesHost(() => page.act("raw"), {installed: false});
    },
    async "host handler works without the stand-in"() {
      const page = await bed.open(APP, {bare: true});
      await reachesHost(() => page.act("raw"), {installed: false});
    },
    async "one real click gives exactly one capture"() {
      const page = await bed.open(APP);
      const {pickers, granted: before} = standIn.stats;
      const outcome = await page.share(bed.SCREEN);
      granted(outcome, "video");
      if (bed.realScreen) assert.equal(outcome.surface, "monitor");
      shows(await page.run("bed.colour()"), MARKER);
      await reachesHost(() => page.act("raw"));
      assert.equal(standIn.stats.granted, before + 1, "The stand-in must grant one capture");
      assert.equal(standIn.stats.pickers, pickers + 1, "The stand-in must ask once");
    },
    async "the chosen source is captured"() {
      const choices = [
        {source: bed.WINDOW, colour: MARKER, captured: [true, false], surface: "browser"},
        {source: bed.SECOND, colour: SECOND_COLOUR, captured: [false, true], surface: "browser"}
      ];
      if (bed.realScreen) {
        choices.push(
          {source: bed.REAL_WINDOW, colour: SECOND_COLOUR, captured: [false, false], surface: "window"},
          {source: bed.SCREEN, colour: MARKER, captured: [false, false], surface: "monitor"}
        );
      }
      for (const {source, colour, captured, surface} of choices) {
        const page = await bed.open(APP);
        const outcome = await page.share(source);
        granted(outcome, "video");
        assert.equal(outcome.surface, surface);
        shows(await page.run("bed.colour()"), colour);
        // Electron itself says which of the bed's windows it captures as a page.
        const windows = [bed.target, bed.second];
        assert.deepEqual(windows.map(window => window.webContents.isBeingCaptured()), captured);
        await page.stop();
        await bed.until(() => !windows.some(window => window.webContents.isBeingCaptured()), "Electron to release the capture");
      }
    },
    async "scripted click does not arm"() {
      const page = await bed.open(APP);
      await reachesHost(() => page.act("screen", {scripted: true}));
    },
    async "cancel gives no capture"() {
      const page = await bed.open(APP);
      const before = standIn.stats.granted;
      refused(await page.share(bed.CANCEL), NO_SOURCE);
      assert.equal(standIn.stats.granted, before);
      assert.deepEqual((await page.snapshot()).states, []);
    },
    async "cancel uses up the armed click"() {
      const page = await bed.open(APP);
      refused(await page.share(bed.CANCEL), NO_SOURCE);
      await reachesHost(() => page.act("raw"));
    },
    async "scripted click on a source captures nothing"() {
      const page = await bed.open(APP);
      const {granted: before} = standIn.stats;
      const answer = await page.startSharing();
      await page.choose(bed.WINDOW, {scripted: true});
      // Give a wrong picker time to accept the click.
      for (let i = 0; i < 25 && standIn.picker(); i++) await sleep(20);
      assert.ok(standIn.picker(), "The picker must ignore the click and stay open");
      await page.choose(bed.CANCEL);
      refused(await answer(), NO_SOURCE);
      assert.equal(standIn.stats.granted, before);
      assert.deepEqual((await page.snapshot()).states, []);
    },
    async "unarmed request goes to the previous handler"() {
      const page = await bed.open(APP);
      const {handled} = standIn.stats;
      await reachesHost(() => page.act("raw"));
      await reachesDisplayHandler(() => page.act("raw"));
      assert.equal(standIn.stats.handled, handled + 1, "The stand-in must see the request once");
    },
    async "armed click is not usable by another window"() {
      const page = await bed.open(APP);
      const other = await bed.open(APP);
      await armedForPageOnly(page, () => other.act("raw"));
    },
    async "armed click is not usable by a frame"() {
      const page = await bed.open(APP);
      const ask = await page.frame(APP);
      await armedForPageOnly(page, () => ask("getDisplayMedia", {video: true}), {frame: true});
    },
    async "armed click is not usable by another origin"() {
      const page = await bed.open(OTHER);
      const {granted: before} = standIn.stats;
      const {hostPicks} = bed;
      // On Electron 45 the Discord-like host must also let the separate permission through.
      bed.trusting = bed.adapted = true;
      try {
        await page.arm();
        // The careless host allows the request, so only the picker itself can refuse it.
        refused(await asksHost(screenRequest(true), () => page.act("raw")), NO_SOURCE);
      } finally {
        bed.trusting = bed.adapted = false;
      }
      assert.equal(standIn.stats.granted, before);
      assert.equal(bed.hostPicks, hostPicks + (vesktop ? 1 : 0), "Wrong number of calls to the host's handler");
    },
    async "armed click lasts at most 5 seconds"() {
      assert.ok(standIn.armedMs > 0 && standIn.armedMs <= 5000, `The click stays valid for ${standIn.armedMs} ms`);
    },
    // Waits for the real time, so a picker cannot just report a short one.
    async "armed click expires"() {
      const page = await bed.open(APP);
      await page.arm();
      await sleep(standIn.armedMs + 100);
      await reachesHost(() => page.act("raw"));
    },
    async "host handler works after a capture"() {
      const page = await bed.open(APP);
      granted(await page.share(bed.WINDOW), "video");
      await page.stop();
      await reachesHost(() => page.act("raw"));
      const other = await bed.open(APP);
      await reachesHost(() => other.act("raw"));
    },
    async "choosing a screen never opens the camera"() {
      const page = await bed.open(APP);
      const from = bed.requests.length;
      granted(await page.share(bed.SCREEN), "video");
      assert.deepEqual((await page.snapshot()).calls, {getUserMedia: 0, getDisplayMedia: 1});
      // Camera and microphone requests name a device type under `media`. A screen request does not.
      const devices = bed.requests.slice(from).filter(({permission, types}) => permission === "media" && types.length);
      assert.deepEqual(devices, []);
    },
    async "tracks ended after stop"() {
      const page = await openAll();
      await page.stop();
      ended((await page.snapshot()).states, 3);
      await released();
    },
    async "tracks ended after window close"() {
      const page = await openAll();
      ended(await page.close(), 3);
      await released();
    },
    async "stop with the picker open leaves no track"() {
      const page = await bed.open(APP);
      const answer = await page.startSharing();
      await page.stop();
      // A picker that stays open can still answer. That late track must end by itself.
      if (standIn.picker()) await page.choose(bed.WINDOW);
      refused(await answer(), NO_SOURCE);
      const {states} = await page.snapshot();
      ended(states, states.length);
      await released();
    },
    async "unload with the picker open leaves no track"() {
      const page = await bed.open(APP);
      const answer = await page.startSharing();
      standIn.unload();
      assert.equal(standIn.picker(), undefined, "The picker must close");
      refused(await answer(), NO_SOURCE);
      const {states} = await page.snapshot();
      ended(states, states.length);
      await released();
    },
    async "tracks ended after unload"() {
      const page = await openAll();
      standIn.unload();
      const states = async () => (await page.snapshot()).states;
      // The message needs a moment to reach the page. The assertion below gives the verdict.
      for (let i = 0; i < 100 && (await states()).includes("live"); i++) await sleep(20);
      ended(await states(), 3);
      await released();
    },
    async "previous handler restored on unload"() {
      standIn.unload();
      const {handled, asked} = standIn.stats;
      const page = await bed.open(APP);
      await reachesHost(() => page.act("raw"), {installed: false});
      await reachesDisplayHandler(() => page.act("raw"), {installed: false});
      assert.equal(standIn.stats.handled, handled, "The stand-in's display handler must be gone");
      assert.equal(standIn.stats.asked, asked, "The stand-in's permission handler must be gone");
    },
    async "late load leaves the host handler in place"() {
      assert.equal(standIn.stats.late, true, "This profile must load the stand-in after the host");
      const page = await bed.open(APP);
      await reachesHost(() => page.act("screen"));
      await reachesHost(() => page.act("raw"));
      standIn.unload();
      await reachesHost(() => page.act("raw"));
      assert.equal(standIn.stats.pickers, 0, "The stand-in must not add a second picker");
      assert.equal(standIn.stats.handled + standIn.stats.asked, 0, "The stand-in must not answer for the host");
    }
  };
}
