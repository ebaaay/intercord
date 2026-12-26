// A tiny stand-in for the screen picker of slice 16D. It only shows that the test bed works.
// README.md lists what the real picker must provide to take its place.
import {app, BrowserWindow, ipcMain, session} from "electron";
import {join} from "node:path";

const ARMED_MS = 5000;

export function load(getSources) {
  // Electron cannot return a handler that is already set. If the host was first, leave its handler alone.
  const late = app.isReady();
  const previous = {display: [null], permission: [null]};
  const stats = {pickers: 0, granted: 0, handled: 0, late};
  let armed, picker, ses, unloaded = false;

  const isArmed = frame => Boolean(armed && frame && armed.token === frame.frameToken && Date.now() < armed.until);

  async function display(request, callback) {
    stats.handled++;
    if (!isArmed(request.frame)) {
      const handler = previous.display[0];
      return handler ? handler(request, callback) : callback(null);
    }
    armed = undefined;
    const source = await pick(await getSources());
    if (!source || unloaded) return callback(null);
    stats.granted++;
    callback({video: source.video});
  }

  // From Electron 45 the host is asked for `display-capture` first. Answer only for the armed frame.
  function permission(contents, name, callback, details) {
    if (name === "display-capture" && isArmed(contents?.mainFrame)) return callback(true);
    const handler = previous.permission[0];
    return handler ? handler(contents, name, callback, details) : callback(true);
  }

  function pick(sources) {
    stats.pickers++;
    return new Promise(resolve => {
      picker = new BrowserWindow({
        width: 320, height: 240, x: 0, y: 0, show: process.platform !== "win32",
        webPreferences: {preload: join(import.meta.dirname, "picker-preload.cjs"), backgroundThrottling: false}
      });
      const {ipc} = picker.webContents;
      let choice;
      ipc.handle("sources", () => sources.map(source => source.name));
      ipc.once("choose", (_event, index) => {
        choice = sources[index];
        picker.close();
      });
      picker.once("closed", () => {
        picker = undefined;
        resolve(choice);
      });
      picker.loadFile(join(import.meta.dirname, "picker.html"));
    });
  }

  function install() {
    ses = session.defaultSession;
    ses.setDisplayMediaRequestHandler(display);
    ses.setPermissionRequestHandler(permission);
    // Remember what the host registers from now on instead of letting it replace this handler.
    ses.setDisplayMediaRequestHandler = (...args) => void (previous.display = args);
    ses.setPermissionRequestHandler = (...args) => void (previous.permission = args);
  }

  ipcMain.handle("stand-in:arm", event => {
    if (late) return;
    armed = {token: event.senderFrame.frameToken, until: Date.now() + ARMED_MS};
  });
  if (!late) app.once("ready", install);

  return {
    stats,
    picker: () => picker,
    unload() {
      if (unloaded) return;
      unloaded = true;
      armed = undefined;
      picker?.close();
      ipcMain.removeHandler("stand-in:arm");
      for (const contents of BrowserWindow.getAllWindows().map(window => window.webContents)) {
        contents.send("stand-in:unload");
      }
      if (late) return;
      delete ses.setDisplayMediaRequestHandler;
      delete ses.setPermissionRequestHandler;
      ses.setDisplayMediaRequestHandler(...previous.display);
      ses.setPermissionRequestHandler(...previous.permission);
    }
  };
}
