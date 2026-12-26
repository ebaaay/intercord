import assert from "node:assert/strict";
import {APP, OTHER} from "./hosts.mjs";

// The background of page.html. Video colour conversion shifts it by up to about 20.
const MARKER = [176, 48, 128];
const granted = (outcome, kind) => assert.equal(outcome.kind, kind, `Expected a ${kind} track, got ${JSON.stringify(outcome)}`);
const refused = outcome => assert.ok(outcome.error, `Expected a refusal, got ${JSON.stringify(outcome)}`);
const ended = (states, count) => assert.deepEqual(states, Array(count).fill("ended"), "Every track must be ended");

// Check names are also listed in profiles.mjs. The runner compares the two exactly.
export function createChecks(bed) {
  const {standIn} = bed;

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

  // Without a host handler, a refusal is the correct answer for an unarmed request.
  async function reachesHost(page) {
    const before = bed.hostPicks;
    const outcome = await page.act("raw");
    if (bed.host === "vesktop") {
      granted(outcome, "video");
      assert.equal(bed.hostPicks, before + 1, "The host's handler must answer once");
    } else refused(outcome);
  }

  return {
    async "microphone allowed for the app"() {
      granted(await (await bed.open(APP)).act("microphone"), "audio");
    },
    async "camera allowed for the app"() {
      granted(await (await bed.open(APP)).act("camera"), "video");
    },
    async "microphone refused for another origin"() {
      refused(await (await bed.open(OTHER)).act("microphone"));
    },
    async "camera refused for another origin"() {
      refused(await (await bed.open(OTHER)).act("camera"));
    },
    async "unknown permission refused"() {
      assert.equal(await (await bed.open(APP)).run("bed.locate()"), "denied");
    },
    async "screen refused without a handler"() {
      const page = await bed.open(APP, {bare: true});
      const from = bed.requests.length;
      refused(await page.act("raw"));
      // Shows which permission this Electron version asks for, and that the host answered it.
      const expected = bed.major >= 45
        ? {permission: "display-capture", allowed: false, types: ["video"]}
        : {permission: "media", allowed: true, types: []};
      assert.deepEqual(bed.requests.slice(from), [expected]);
    },
    async "host handler works without the stand-in"() {
      await reachesHost(await bed.open(APP, {bare: true}));
    },
    async "one real click gives exactly one capture"() {
      const page = await bed.open(APP);
      const {pickers, granted: before} = standIn.stats;
      const outcome = await page.share(bed.SCREEN);
      granted(outcome, "video");
      if (bed.realScreen) assert.equal(outcome.surface, "monitor");
      const colour = await page.run("bed.colour()");
      assert.ok(colour.every((value, i) => Math.abs(value - MARKER[i]) < 32), `Wrong picture: ${colour}`);
      await reachesHost(page);
      assert.equal(standIn.stats.granted, before + 1, "The stand-in must grant one capture");
      assert.equal(standIn.stats.pickers, pickers + 1, "The stand-in must ask once");
    },
    async "scripted click does not arm"() {
      const page = await bed.open(APP);
      const {pickers} = standIn.stats;
      await page.act("screen", {scripted: true});
      assert.equal(standIn.stats.pickers, pickers, "The picker must stay closed");
    },
    async "cancel gives no capture"() {
      const page = await bed.open(APP);
      const before = standIn.stats.granted;
      refused(await page.share(bed.CANCEL));
      assert.equal(standIn.stats.granted, before);
      assert.deepEqual((await page.snapshot()).states, []);
    },
    async "unarmed request goes to the previous handler"() {
      const {pickers, handled} = standIn.stats;
      await reachesHost(await bed.open(APP));
      assert.equal(standIn.stats.pickers, pickers, "The picker must stay closed");
      if (bed.host === "vesktop") assert.equal(standIn.stats.handled, handled + 1, "The stand-in must see the request");
    },
    async "host handler works after a capture"() {
      const page = await bed.open(APP);
      granted(await page.share(bed.WINDOW), "video");
      await page.press("stop");
      await reachesHost(page);
      await reachesHost(await bed.open(APP));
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
      await page.press("stop");
      ended((await page.snapshot()).states, 3);
      await released();
    },
    async "tracks ended after window close"() {
      const page = await openAll();
      ended(await page.close(), 3);
      await released();
    },
    async "tracks ended after unload"() {
      const page = await openAll();
      standIn.unload();
      await bed.until(async () => (await page.snapshot()).states.every(state => state === "ended"), "tracks to end")
        .catch(() => {});
      ended((await page.snapshot()).states, 3);
      await released();
    },
    async "previous handler restored on unload"() {
      standIn.unload();
      const {handled} = standIn.stats;
      await reachesHost(await bed.open(APP));
      assert.equal(standIn.stats.handled, handled, "The stand-in must be gone");
    },
    async "late load leaves the host handler in place"() {
      assert.equal(standIn.stats.late, true, "This profile must load the stand-in after the host");
      const page = await bed.open(APP);
      const before = bed.hostPicks;
      granted(await page.act("screen"), "video");
      assert.equal(bed.hostPicks, before + 1, "The host's handler must answer once");
      assert.equal(standIn.stats.pickers, 0, "The stand-in must not add a second picker");
      await reachesHost(page);
      standIn.unload();
      await reachesHost(page);
    }
  };
}
