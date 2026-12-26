// The exact checks each profile must report. A missing, extra or repeated name fails the run.
const device = [
  "microphone allowed for the app",
  "camera allowed for the app",
  "microphone refused for another origin",
  "camera refused for another origin",
  "unknown permission refused"
];
const sharing = [
  "one real click gives exactly one capture",
  "scripted click does not arm",
  "cancel gives no capture",
  "unarmed request goes to the previous handler",
  "host handler works after a capture",
  "choosing a screen never opens the camera",
  "tracks ended after stop",
  "tracks ended after window close",
  // These two unload the stand-in, so they stay last and in this order.
  "tracks ended after unload",
  "previous handler restored on unload"
];
const discord = [...device, "screen refused without a handler", ...sharing.filter(name => name !== "host handler works after a capture")];
const vesktop = [...device, "host handler works without the stand-in", ...sharing];

export const versions = {electron: "44.13.2", "electron-45": "45.8.2"};
export const profiles = {
  "discord-44": {package: "electron", host: "discord", order: "early", checks: discord},
  "vesktop-44": {package: "electron", host: "vesktop", order: "early", checks: vesktop},
  "discord-45": {package: "electron-45", host: "discord", order: "early", checks: discord},
  "vesktop-45": {package: "electron-45", host: "vesktop", order: "early", checks: vesktop},
  // The order Vesktop really uses: its handler exists before any Vencord plugin loads.
  "vesktop-late-45": {
    package: "electron-45", host: "vesktop", order: "late",
    checks: [...device, "host handler works without the stand-in", "late load leaves the host handler in place"]
  }
};
