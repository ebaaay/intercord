// A tiny stand-in for the screen picker of slice 16D. It only shows that the test bed works.
// README.md lists what the real picker must provide to take its place.
import {app, BrowserWindow, ipcMain, session, webContents} from "electron";
import {join} from "node:path";

const ARMED_MS = 5000;

export function load(getSources, {inPage = false, visible = true, origin} = {}) {
  // Electron cannot return a handler that is already set. If the host was first, leave its handler alone.
  const late = app.isReady();
  const previous = {display: [null], permission: [null]};
  const stats = {pickers: 0, granted: 0, handled: 0, asked: 0, late};
  let armed, open, ses, unloaded = false;

  // Any page can arm itself, so this decides who gets an answer. It never relies on the host for that:
  // the armed top-level frame must show the app, and the request must come from the app's origin.
  const ours = url => URL.canParse(url) && new URL(url).origin === origin;
  const isArmed = (frame, requester) => Boolean(armed && frame && armed.token === frame.frameToken && Date.now() < armed.until
    && ours(frame.url) && ours(requester));

  async function display(request, callback) {
    stats.handled++;
    if (!isArmed(request.frame, request.securityOrigin)) {
      const handler = previous.display[0];
      return handler ? handler(request, callback) : callback(null);
    }
    armed = undefined;
    const source = await pick(await getSources(), webContents.fromFrame(request.frame));
    if (!source || unloaded) return callback(null);
    stats.granted++;
    callback({video: source.video});
  }

  // From Electron 45 the host is asked for `display-capture` first. Answer only for the armed page,
  // and not for a frame inside it.
  function permission(contents, name, callback, details) {
    stats.asked++;
    if (name === "display-capture" && details.isMainFrame && isArmed(contents?.mainFrame, details.requestingUrl)) {
      return callback(true);
    }
    const handler = previous.permission[0];
    return handler ? handler(contents, name, callback, details) : callback(true);
  }

  // The picker is a window of its own, or part of the page that asked.
  function pick(sources, page) {
    stats.pickers++;
    const names = sources.map(source => source.name);
    return new Promise(resolve => {
      const window = inPage ? undefined : new BrowserWindow({
        width: 320, height: 240, x: 0, y: 0, show: visible,
        webPreferences: {preload: join(import.meta.dirname, "picker-preload.cjs"), backgroundThrottling: false}
      });
      const mine = {
        contents: window?.webContents ?? page,
        finish(index) {
          if (open !== mine) return;
          open = undefined;
          if (window && !window.isDestroyed()) window.close();
          if (!window && !page.isDestroyed()) page.send("picker:hide");
          resolve(sources[index]);
        }
      };
      open = mine;
      page.once("destroyed", () => mine.finish());
      if (!window) return page.send("picker:show", names);
      window.once("closed", () => mine.finish());
      // The window can close while it still loads.
      mine.contents.once("did-finish-load", () => {
        if (!mine.contents.isDestroyed()) mine.contents.send("picker:show", names);
      });
      window.loadFile(join(import.meta.dirname, "picker.html")).catch(() => mine.finish());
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

  ipcMain.handle("picker:arm", event => {
    if (late || unloaded) return;
    armed = {token: event.senderFrame.frameToken, until: Date.now() + ARMED_MS};
  });
  ipcMain.handle("picker:choose", (event, index) => {
    if (event.sender === open?.contents) open.finish(index);
  });
  if (!late) app.once("ready", install);

  return {
    stats,
    armedMs: ARMED_MS,
    picker: () => open?.contents,
    unload() {
      if (unloaded) return;
      unloaded = true;
      armed = undefined;
      open?.finish();
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("picker:unload");
      if (late) return;
      delete ses.setDisplayMediaRequestHandler;
      delete ses.setPermissionRequestHandler;
      ses.setDisplayMediaRequestHandler(...previous.display);
      ses.setPermissionRequestHandler(...previous.permission);
    }
  };
}
