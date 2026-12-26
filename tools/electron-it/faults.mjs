// Deliberate faults in the hosts: replace `from` with `to` in a copy of app/, then expect `check`
// to fail on its assertion in every profile listed. The picker's own faults are in its folder.
const file = "hosts.mjs";
const discord = ["discord-44", "discord-45"], vesktop = ["vesktop-44", "vesktop-45", "vesktop-late-45"];
const discordRule = "known && origin(details.requestingUrl) === APP";
const vesktopRule = "known.has(permission) && mainFrame && origin(url) === APP";
const vesktopAnswer = "const allowed = allows(permission, details.requestingUrl, details.isMainFrame);";
const refuses = type => ` && !details.mediaTypes.includes("${type}")`;

export const faults = [
  {check: "microphone allowed for the app", profiles: discord, file, from: discordRule, to: discordRule + refuses("audio")},
  {
    check: "microphone allowed for the app", profiles: vesktop, file,
    from: vesktopAnswer, to: vesktopAnswer.replace(";", refuses("audio") + ";")
  },
  {check: "camera allowed for the app", profiles: discord, file, from: discordRule, to: discordRule + refuses("video")},
  {
    check: "camera allowed for the app", profiles: vesktop, file,
    from: vesktopAnswer, to: vesktopAnswer.replace(";", refuses("video") + ";")
  },
  ...["microphone", "camera"].flatMap(device => [
    {check: `${device} refused for another origin`, profiles: discord, file, from: discordRule, to: "known"},
    {check: `${device} refused for another origin`, profiles: vesktop, file, from: vesktopRule, to: "known.has(permission) && mainFrame"}
  ]),
  {check: "microphone refused for a frame of another origin", profiles: discord, file, from: discordRule, to: "known"},
  {check: "microphone refused for a frame of another origin", profiles: vesktop, file, from: vesktopRule, to: "known.has(permission)"},
  {check: "microphone refused for a frame of the app", profiles: vesktop, file, from: "mainFrame && ", to: ""},
  {check: "unknown permission refused", profiles: discord, file, from: discordRule, to: "origin(details.requestingUrl) === APP"},
  {check: "unknown permission refused", profiles: vesktop, file, from: "known.has(permission) && ", to: ""},
  {
    // Only the display handler is wrong, so the permission request alone looks fine.
    check: "screen refused without a handler", profiles: ["discord-44"], file,
    from: "function discord(session, bed) {",
    to: "function discord(session, bed) {\n  session.setDisplayMediaRequestHandler((_request, callback) => callback({video: bed.target.webContents.mainFrame}));"
  },
  {
    // A host that treats Electron 45's separate permission like `media`.
    check: "screen refused without a handler", profiles: ["discord-45"], file,
    from: "(bed.adapted && permission", to: "(permission"
  },
  {check: "host handler works without the stand-in", profiles: vesktop, file, from: "callback(allowed ? {", to: "callback(!allowed ? {"},
  // On Electron 44 the host refuses a frame before the picker sees it, so its own rule must be broken.
  {check: "armed click is not usable by a frame", profiles: ["vesktop-44", "vesktop-45"], file, from: "mainFrame && ", to: ""}
];

// Added to the end of main.mjs. The run must report each error and exit, without a dialog.
export const crashes = [
  {name: "failed import", code: 'await import("./missing.mjs");', expect: "missing.mjs"},
  {name: "uncaught exception", code: 'setTimeout(() => { throw new Error("deliberate exception"); }, 0);', expect: "deliberate exception"},
  {name: "unhandled rejection", code: 'Promise.reject(new Error("deliberate rejection"));', expect: "deliberate rejection"}
];
