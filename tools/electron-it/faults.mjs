// One deliberate fault per check: replace `from` with `to` in a copy of app/, then expect
// exactly that check to fail on its assertion. This is how the bed proves its checks can fail.
const HOST = "hosts.mjs", MAIN = "stand-in/main.mjs", PAGE = "stand-in/page.mjs";
const discordAllows = 'permission === "media" && origin(details.requestingUrl) === APP';

export const faults = [
  {
    check: "microphone allowed for the app", profile: "discord-44", file: HOST,
    from: discordAllows, to: discordAllows + ' && !details.mediaTypes.includes("audio")'
  },
  {
    check: "camera allowed for the app", profile: "discord-44", file: HOST,
    from: discordAllows, to: discordAllows + ' && !details.mediaTypes.includes("video")'
  },
  {
    check: "microphone refused for another origin", profile: "discord-44", file: HOST,
    from: discordAllows, to: 'permission === "media"'
  },
  {
    check: "camera refused for another origin", profile: "discord-44", file: HOST,
    from: discordAllows, to: 'permission === "media"'
  },
  {
    check: "unknown permission refused", profile: "discord-44", file: HOST,
    from: discordAllows, to: "origin(details.requestingUrl) === APP"
  },
  {
    check: "screen refused without a handler", profile: "discord-44", file: HOST,
    from: "function discord(session, bed) {",
    to: "function discord(session, bed) {\n  session.setDisplayMediaRequestHandler((_request, callback) => callback({video: bed.target.webContents.mainFrame}));"
  },
  {
    // A host that treats Electron 45's separate permission like `media`.
    check: "screen refused without a handler", profile: "discord-45", file: HOST,
    from: 'permission === "media" &&', to: '["media", "display-capture"].includes(permission) &&'
  },
  {
    check: "host handler works without the stand-in", profile: "vesktop-45", file: HOST,
    from: '"media", "display-capture", "fullscreen"', to: '"media", "fullscreen"'
  },
  {
    // The click stays armed, so a second request opens the picker's source again.
    check: "one real click gives exactly one capture", profile: "vesktop-44", file: MAIN,
    from: "    armed = undefined;\n    const source = await pick(await getSources());",
    to: "    const source = stats.granted ? (await getSources())[0] : await pick(await getSources());"
  },
  {
    // On Electron 45 the armed click must also answer `display-capture`.
    check: "one real click gives exactly one capture", profile: "discord-45", file: MAIN,
    from: 'name === "display-capture" && isArmed(contents?.mainFrame)', to: "false"
  },
  {
    check: "scripted click does not arm", profile: "discord-44", file: PAGE,
    from: "if (event.isTrusted) await", to: "await"
  },
  {
    check: "cancel gives no capture", profile: "discord-44", file: MAIN,
    from: "resolve(choice);", to: "resolve(choice ?? sources[0]);"
  },
  {
    check: "unarmed request goes to the previous handler", profile: "vesktop-44", file: MAIN,
    from: "return handler ? handler(request, callback) : callback(null);", to: "return callback(null);"
  },
  {
    check: "host handler works after a capture", profile: "vesktop-44", file: MAIN,
    from: "    stats.granted++;", to: "    stats.granted++;\n    previous.display = [null];"
  },
  {
    check: "choosing a screen never opens the camera", profile: "discord-44", file: PAGE,
    from: "      return keep(await navigator.mediaDevices.getDisplayMedia({video: true}));",
    to: "      const screen = keep(await navigator.mediaDevices.getDisplayMedia({video: true}));\n      await navigator.mediaDevices.getUserMedia({video: true});\n      return screen;"
  },
  {
    // Forgets one kind of track.
    check: "tracks ended after stop", profile: "discord-44", file: PAGE,
    from: "for (const track of tracks) track.stop();", to: 'for (const track of tracks) if (track.kind === "video") track.stop();'
  },
  {
    check: "tracks ended after window close", profile: "discord-44", file: PAGE,
    from: '  window.addEventListener("pagehide", () => stop());\n', to: ""
  },
  {
    check: "tracks ended after unload", profile: "discord-44", file: PAGE,
    from: "  native.onUnload(() => stop());\n", to: ""
  },
  {
    check: "previous handler restored on unload", profile: "vesktop-44", file: MAIN,
    from: "ses.setDisplayMediaRequestHandler(...previous.display);", to: "ses.setDisplayMediaRequestHandler(null);"
  },
  {
    check: "late load leaves the host handler in place", profile: "vesktop-late-45", file: MAIN,
    from: 'if (!late) app.once("ready", install);', to: "install();"
  }
];
