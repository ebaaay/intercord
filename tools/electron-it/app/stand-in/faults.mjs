// Deliberate faults in the stand-in, in the format of ../../faults.mjs. Files are relative to this folder.
const early = ["discord-44", "vesktop-44", "discord-45", "vesktop-45"];
const all = [...early, "discord-44-in-page"];
const vesktop = ["vesktop-44", "vesktop-45"];
const file = "main.mjs", page = "page.mjs";
const forwardPermission = "return handler ? handler(contents, name, callback, details) : callback(true);";
const restoreDisplay = "      ses.setDisplayMediaRequestHandler(...previous.display);\n";
const restorePermission = "      ses.setPermissionRequestHandler(...previous.permission);\n";
const armed = "armed && frame && armed.token === frame.frameToken && Date.now() < armed.until";

export const faults = [
  {
    // The click stays armed, so a second request gets a source as well.
    check: "one real click gives exactly one capture", profiles: all, file,
    from: "    armed = undefined;\n    const source = await pick(await getSources(), webContents.fromFrame(request.frame));",
    to: "    const source = stats.granted ? (await getSources())[0] : await pick(await getSources(), webContents.fromFrame(request.frame));"
  },
  {
    // On Electron 45 the armed click must also answer `display-capture`.
    check: "one real click gives exactly one capture", profiles: ["discord-45"], file,
    from: 'name === "display-capture" && details.isMainFrame && isArmed(contents?.mainFrame, details.requestingUrl)', to: "false"
  },
  {check: "scripted click does not arm", profiles: early, file: page, from: "if (event.isTrusted) await", to: "await"},
  {check: "cancel gives no capture", profiles: all, file, from: "resolve(sources[index]);", to: "resolve(sources[index] ?? sources[0]);"},
  {
    // Cancelling gives the click back, so the next request opens the picker again.
    check: "cancel uses up the armed click", profiles: all, file,
    from: "    armed = undefined;\n    const source = await pick(await getSources(), webContents.fromFrame(request.frame));\n",
    to: "    const click = armed;\n    armed = undefined;\n    const source = await pick(await getSources(), webContents.fromFrame(request.frame));\n    if (!source) armed = click;\n"
  },
  {
    check: "scripted click on a source captures nothing", profiles: early, file: "picker-preload.cjs",
    from: "event.isTrusted && ", to: ""
  },
  {
    check: "scripted click on a source captures nothing", profiles: ["discord-44-in-page"], file: page,
    from: "event.isTrusted && ", to: ""
  },
  {
    check: "unarmed request goes to the previous handler", profiles: vesktop, file,
    from: "return handler ? handler(request, callback) : callback(null);", to: "return callback(null);"
  },
  {
    check: "unarmed request goes to the previous handler", profiles: early, file,
    from: forwardPermission, to: "return callback(true);"
  },
  {
    check: "unarmed request goes to the previous handler", profiles: ["discord-45", "vesktop-45"], file,
    from: " && details.isMainFrame && isArmed(contents?.mainFrame, details.requestingUrl)", to: ""
  },
  {
    // Wrong only in the display handler, behind the permission that Discord refuses on Electron 45.
    check: "unarmed request goes to the previous handler", profiles: ["discord-44", "discord-45"], file,
    from: "handler(request, callback) : callback(null);", to: "handler(request, callback) : getSources().then(([source]) => callback({video: source.video}));"
  },
  {check: "armed click is not usable by another window", profiles: early, file, from: armed, to: "armed && frame && Date.now() < armed.until"},
  {check: "armed click is not usable by a frame", profiles: ["discord-44"], file, from: armed, to: "armed && frame && Date.now() < armed.until"},
  {
    check: "armed click is not usable by a frame", profiles: ["discord-45", "vesktop-45"], file,
    from: "details.isMainFrame && ", to: ""
  },
  {check: "armed click is not usable by another origin", profiles: early, file, from: "\n    && ours(frame.url) && ours(requester)", to: ""},
  {
    check: "the chosen source is captured", profiles: all, file,
    from: "resolve(sources[index]);", to: "resolve(sources[index] && sources[(index + 1) % sources.length]);"
  },
  {check: "armed click lasts at most 5 seconds", profiles: early, file, from: "ARMED_MS = 5000", to: "ARMED_MS = 60_000"},
  {check: "armed click expires", profiles: early, file, from: " && Date.now() < armed.until", to: ""},
  {check: "host handler works after a capture", profiles: vesktop, file, from: "    stats.granted++;", to: "    stats.granted++;\n    previous.display = [null];"},
  {
    check: "choosing a screen never opens the camera", profiles: early, file: page,
    from: "return open(() => media.getDisplayMedia({video: true}));",
    to: "const screen = await open(() => media.getDisplayMedia({video: true}));\n      await media.getUserMedia({video: true});\n      return screen;"
  },
  {
    // Forgets one kind of track.
    check: "tracks ended after stop", profiles: early, file: page,
    from: "    for (const track of tracks) track.stop();", to: '    for (const track of tracks) if (track.kind === "video") track.stop();'
  },
  {check: "tracks ended after window close", profiles: early, file: page, from: '  window.addEventListener("pagehide", () => stop());\n', to: ""},
  {check: "tracks ended after unload", profiles: early, file: page, from: '  native.on("unload", () => stop());\n', to: ""},
  {check: "stop with the picker open leaves no track", profiles: all, file: page, from: "    visit++;\n", to: ""},
  {check: "unload with the picker open leaves no track", profiles: all, file, from: "      open?.finish();\n", to: ""},
  {check: "previous handler restored on unload", profiles: early, file, from: restoreDisplay, to: ""},
  {check: "previous handler restored on unload", profiles: early, file, from: restorePermission, to: ""},
  {check: "previous handler restored on unload", profiles: vesktop, file, from: restoreDisplay, to: "      ses.setDisplayMediaRequestHandler(null);\n"},
  {check: "late load leaves the host handler in place", profiles: ["vesktop-late-45"], file, from: 'if (!late) app.once("ready", install);', to: "install();"}
];
