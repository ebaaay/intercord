import {app, BrowserWindow, desktopCapturer, ipcMain, net, session} from "electron";
import {once} from "node:events";
import {appendFileSync} from "node:fs";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {APP, hosts} from "./hosts.mjs";
import {createChecks} from "./checks.mjs";
import {load} from "./stand-in/main.mjs";

const {host, order, checks: wanted, results, userData} = JSON.parse(process.env.ELECTRON_IT);
const windows = process.platform === "win32";
// Only an upper limit. A busy machine can need seconds to start one renderer process.
const WAIT_MS = 20_000;

app.setPath("userData", userData);
app.enableSandbox();
app.disableHardwareAcceleration();
// Fake devices only. Never add use-fake-ui-for-media-stream: it answers the permission prompt itself.
app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("mute-audio");
// Hidden windows get background priority. On a busy PC that delayed the picker by up to 20 seconds.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.on("window-all-closed", () => {});

const bed = {
  host, WINDOW: 0, SCREEN: windows ? 0 : 1, CANCEL: -1,
  // On Windows the bed stays invisible and never lists or captures the user's screen.
  realScreen: !windows,
  major: Number(process.versions.electron.split(".")[0]),
  requests: [], hostPicks: 0, target: undefined, standIn: undefined, until, open
};

async function getSources() {
  const own = {name: "Test window", video: bed.target.webContents.mainFrame};
  if (windows) return [own];
  const [screen] = await desktopCapturer.getSources({types: ["screen"], thumbnailSize: {width: 0, height: 0}});
  return [own, {name: "Entire screen", video: screen}];
}

async function until(test, what) {
  const end = Date.now() + WAIT_MS;
  while (!await test()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
    await sleep(25);
  }
}

// Serve both origins from this folder. Nothing reaches the network.
function serve(ses) {
  ses.protocol.handle("https", request => {
    const {pathname} = new URL(request.url);
    const file = {"/": "page.html", "/page.mjs": "page.mjs", "/stand-in/page.mjs": "stand-in/page.mjs"}[pathname];
    if (!file) return new Response(null, {status: 404});
    return net.fetch(pathToFileURL(join(import.meta.dirname, file)).href);
  });
}

function createWindow(ses) {
  return new BrowserWindow({
    width: 800, height: 600, x: 0, y: 0, frame: false, show: !windows,
    webPreferences: {session: ses, preload: join(import.meta.dirname, "preload.cjs"), backgroundThrottling: false}
  });
}

// Input goes through Chromium's own input path, so the page sees a trusted event and a user gesture.
// Chromium drops input that arrives before a window's first frame. Move the pointer until the page
// has seen it over the button, then click exactly once. Never repeat the click itself.
async function press(contents, selector) {
  const at = await contents.executeJavaScript(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button) return;
    window.pointerSeen = false;
    button.addEventListener("mousemove", event => window.pointerSeen ||= event.isTrusted);
    const box = button.getBoundingClientRect();
    return {x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2)};
  })()`);
  if (!at) return false;
  let moves = 0;
  await until(() => {
    contents.sendInputEvent({type: "mouseMove", x: at.x + moves++ % 2, y: at.y});
    return contents.executeJavaScript("window.pointerSeen");
  }, "the pointer to reach the page");
  contents.sendInputEvent({type: "mouseDown", button: "left", clickCount: 1, ...at});
  contents.sendInputEvent({type: "mouseUp", button: "left", clickCount: 1, ...at});
  return true;
}

async function open(origin, {bare = false} = {}) {
  const window = createWindow(bare ? session.fromPartition("bare") : session.defaultSession);
  const contents = window.webContents;
  await window.loadURL(origin + "/");
  const run = code => contents.executeJavaScript(code);
  await until(() => run("Boolean(window.bed)"), "the page");
  const snapshot = () => run("bed.snapshot()");
  const answered = async count => (await snapshot()).outcomes.length > count;
  const outcome = async count => {
    await until(() => answered(count), "an answer");
    return (await snapshot()).outcomes[count];
  };
  return {
    run, snapshot,
    async press(id) {
      await press(contents, "#" + id);
      // A later script runs after the click, because both use the page's main thread.
      await sleep(100);
    },
    async act(id, {scripted = false} = {}) {
      const {length} = (await snapshot()).outcomes;
      if (scripted) await run(`document.getElementById(${JSON.stringify(id)}).click()`);
      else await press(contents, "#" + id);
      // Only share() expects the picker. Anywhere else it is a wrong answer.
      await until(async () => bed.standIn.picker() || await answered(length), "an answer");
      return bed.standIn.picker() ? {picker: "opened"} : outcome(length);
    },
    async share(source) {
      const {length} = (await snapshot()).outcomes;
      await press(contents, "#screen");
      await until(async () => bed.standIn.picker() || await answered(length), "the picker");
      if (!bed.standIn.picker()) return outcome(length);
      const picker = bed.standIn.picker().webContents;
      await until(() => !picker.isLoading() && press(picker, `[data-source="${source}"]`), "the picker button");
      return outcome(length);
    },
    async close() {
      const report = once(ipcMain, "bed:hidden", {signal: AbortSignal.timeout(WAIT_MS)});
      window.close();
      return (await report)[1];
    }
  };
}

function report(line) {
  appendFileSync(results, JSON.stringify(line) + "\n");
}

function startHost() {
  for (const ses of [session.defaultSession, session.fromPartition("bare")]) {
    serve(ses);
    hosts[host](ses, bed);
  }
}

async function main() {
  startHost();
  if (order === "late") bed.standIn = load(getSources);
  const checks = createChecks(bed);
  for (const name of wanted) {
    const started = Date.now();
    try {
      // A fresh window to capture, so a late release from one check cannot affect the next.
      bed.target = createWindow(session.fromPartition("bare"));
      await bed.target.loadURL(APP + "/");
      await checks[name]();
      report({name, pass: true, ms: Date.now() - started});
    } catch (error) {
      report({name, pass: false, ms: Date.now() - started, assertion: error.code === "ERR_ASSERTION", message: error.message});
    }
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  }
  report({done: true, electron: process.versions.electron});
  app.exit(0);
}

if (order === "early") bed.standIn = load(getSources);
app.whenReady().then(main).catch(error => {
  report({error: error.stack});
  app.exit(1);
});
