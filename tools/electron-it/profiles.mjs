// The exact checks each profile must report. A missing, extra or repeated name fails the run.
const device = [
  "microphone allowed for the app",
  "camera allowed for the app",
  "microphone refused for another origin",
  "camera refused for another origin",
  "microphone refused for a frame of another origin",
  "unknown permission refused"
];
const sharing = [
  "one real click gives exactly one capture",
  "the chosen source is captured",
  "scripted click does not arm",
  "cancel gives no capture",
  "cancel uses up the armed click",
  "scripted click on a source captures nothing",
  "unarmed request goes to the previous handler",
  "armed click is not usable by another window",
  "armed click is not usable by a frame",
  "armed click is not usable by another origin",
  "armed click lasts at most 5 seconds",
  "armed click expires",
  "choosing a screen never opens the camera",
  "tracks ended after stop",
  "tracks ended after window close",
  "stop with the picker open leaves no track",
  "unload with the picker open leaves no track",
  // These two unload the picker, so they stay last and in this order.
  "tracks ended after unload",
  "previous handler restored on unload"
];
const vesktopHost = [...device, "microphone refused for a frame of the app", "host handler works without the stand-in"];
const discord = [...device, "screen refused without a handler", ...sharing];
const vesktop = [...vesktopHost, "host handler works after a capture", ...sharing];

// Unloading is final, so this check needs an Electron process of its own.
export const alone = new Set(["unload with the picker open leaves no track"]);

export const versions = {electron: "44.13.2", "electron-45": "45.8.2"};
export const profiles = {
  "discord-44": {package: "electron", host: "discord", order: "early", checks: discord},
  "vesktop-44": {package: "electron", host: "vesktop", order: "early", checks: vesktop},
  "discord-45": {package: "electron-45", host: "discord", order: "early", checks: discord},
  "vesktop-45": {package: "electron-45", host: "vesktop", order: "early", checks: vesktop},
  // The order Vesktop really uses: its handler exists before any Vencord plugin loads.
  "vesktop-late-45": {
    package: "electron-45", host: "vesktop", order: "late",
    checks: [...vesktopHost, "late load leaves the host handler in place"]
  },
  // The same checks with a picker that is part of the page instead of a window.
  "discord-44-in-page": {
    package: "electron", host: "discord", order: "early", inPage: true,
    checks: [
      "one real click gives exactly one capture",
      "the chosen source is captured",
      "cancel gives no capture",
      "cancel uses up the armed click",
      "scripted click on a source captures nothing",
      "stop with the picker open leaves no track",
      "unload with the picker open leaves no track"
    ]
  }
};
