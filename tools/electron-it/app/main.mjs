import {app, BrowserWindow, desktopCapturer, ipcMain, net, session} from "electron";
import {once} from "node:events";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {config, report} from "./config.mjs";
import {APP, hosts} from "./hosts.mjs";
import {createChecks, SECOND_COLOUR} from "./checks.mjs";

const {host, order, inPage, checks: wanted, userData, picker: pickerDir} = config;
const {load} = await import(pathToFileURL(join(pickerDir, "main.mjs")).href);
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
  // Places in the list of getSources(). Windows has no screen source, so its first window stands in.
  host, WINDOW: 0, SECOND: 1, REAL_WINDOW: windows ? undefined : 2, SCREEN: windows ? 0 : 3, CANCEL: -1,
  // On Windows the bed stays invisible and never lists or captures the user's screen.
  realScreen: !windows,
  major: Number(process.versions.electron.split(".")[0]),
  requests: [], hostPicks: 0, adapted: false, trusting: false, target: undefined, second: undefined, standIn: undefined, until, open
};

async function getSources() {
  const frames = [
    {name: "Test window", video: bed.target.webContents.mainFrame},
    {name: "Second window", video: bed.second.webContents.mainFrame}
  ];
  if (windows) return frames;
  // The operating system's own capture of one window. Its ID is known, so nothing lists other windows.
  const name = "Second window, captured by the system";
  const real = {name, video: {id: bed.second.getMediaSourceId(), name}};
  const [screen] = await desktopCapturer.getSources({types: ["screen"], thumbnailSize: {width: 0, height: 0}});
  return [...frames, real, {name: "Entire screen", video: screen}];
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
    if (pathname === "/frame") return new Response("<!doctype html><title>Frame</title>", {headers: {"content-type": "text/html"}});
    const own = {"/": "page.html", "/page.mjs": "page.mjs"}[pathname];
    const module = /^\/picker\/([\w-]+\.mjs)$/.exec(pathname)?.[1];
    if (!own && !module) return new Response(null, {status: 404});
    return net.fetch(pathToFileURL(own ? join(import.meta.dirname, own) : join(pickerDir, module)).href);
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
  // Only share() expects the picker. Anywhere else it is a wrong answer.
  const settle = async (test, answer) => {
    await until(async () => bed.standIn?.picker() || await test(), "an answer");
    return bed.standIn?.picker() ? {picker: "opened"} : answer();
  };
  const share = async () => {
    const {length} = (await snapshot()).outcomes;
    await press(contents, "#screen");
    await until(async () => bed.standIn.picker() || await answered(length), "the picker");
    return length;
  };
  // Works for a picker in its own window and for one inside the page.
  const choose = async (source, {scripted = false} = {}) => {
    const picker = bed.standIn.picker();
    const selector = `[data-source="${source}"]`;
    const click = scripted
      // Click after the answer is sent, because a picker that wrongly accepts it closes at once.
      ? () => picker.executeJavaScript(`(button => {
          if (button) setTimeout(() => button.click(), 0);
          return Boolean(button);
        })(document.querySelector(${JSON.stringify(selector)}))`)
      : () => press(picker, selector);
    await until(() => !picker.isLoading() && click(), "the picker button");
  };
  return {
    run, snapshot, choose,
    arm: () => run("bed.arm()"),
    async stop() {
      const {stops} = await snapshot();
      await press(contents, "#stop");
      await until(async () => (await snapshot()).stops > stops, "the stop button");
    },
    // Starts sharing and leaves the picker open. The answer comes from the returned function.
    async startSharing() {
      const count = await share();
      return () => outcome(count);
    },
    async act(id, {scripted = false} = {}) {
      const {length} = (await snapshot()).outcomes;
      if (scripted) await run(`document.getElementById(${JSON.stringify(id)}).click()`);
      else await press(contents, "#" + id);
      return settle(() => answered(length), () => outcome(length));
    },
    async share(source) {
      const count = await share();
      if (bed.standIn.picker()) await choose(source);
      return outcome(count);
    },
    // A frame inside the page that asks for devices or the screen directly.
    async frame(origin) {
      await run(`new Promise(resolve => {
        const frame = document.createElement("iframe");
        frame.allow = "microphone; camera; display-capture";
        frame.src = ${JSON.stringify(origin + "/frame")};
        frame.onload = () => resolve();
        document.body.append(frame);
      })`);
      const [frame] = contents.mainFrame.frames;
      return async (method, constraints) => {
        let answer;
        // The second argument gives the frame a user gesture. sendInputEvent cannot reach every frame.
        frame.executeJavaScript(`navigator.mediaDevices.${method}(${JSON.stringify(constraints)})
          .then(stream => ({kind: stream.getTracks()[0].kind}), error => ({error: error.name}))`, true)
          .then(value => answer = value, error => answer = {error: String(error)});
        return settle(() => answer, () => answer);
      };
    },
    async close() {
      const report = once(ipcMain, "bed:hidden", {signal: AbortSignal.timeout(WAIT_MS)});
      window.close();
      return (await report)[1];
    }
  };
}

function startHost() {
  for (const ses of [session.defaultSession, session.fromPartition("bare")]) {
    serve(ses);
    hosts[host](ses, bed);
  }
}

async function main() {
  startHost();
  if (order === "late") bed.standIn = load(getSources, options);
  const checks = createChecks(bed);
  for (const name of wanted) {
    const started = Date.now();
    try {
      // Fresh windows to capture, so a late release from one check cannot affect the next.
      for (const key of ["target", "second"]) {
        bed[key] = createWindow(session.fromPartition("bare"));
        await bed[key].loadURL(APP + "/");
      }
      await bed.second.webContents.executeJavaScript(`document.body.style.background = "rgb(${SECOND_COLOUR})"; 0`);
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

const options = {inPage, visible: !windows, origin: APP};
if (order === "early") bed.standIn = load(getSources, options);
// entry.mjs reports a rejection and exits.
app.whenReady().then(main);
