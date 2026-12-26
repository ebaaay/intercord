// The bed opens windows and captures the screen, so it must not land on someone's desktop.
import {spawn} from "node:child_process";

// Returns the environment for Electron. On Linux it starts a private Xvfb.
export async function display(platform, visible, own) {
  // On Windows every window stays hidden and only the bed's own window is captured.
  if (platform === "win32" || visible) return {};
  if (platform !== "linux") {
    throw new Error("This opens windows and captures the real screen. Add --visible to allow that.");
  }
  const xvfb = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1280x720x24", "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", "pipe", "pipe"]
  });
  own(xvfb);
  let log = "";
  xvfb.stderr.on("data", data => log += data);
  const number = await new Promise((resolve, reject) => {
    xvfb.once("error", () => reject(new Error("Xvfb is not on PATH. Install it, see README.md, or add --visible.")));
    xvfb.once("close", code => reject(new Error(`Xvfb exited with ${code}\n${log}`)));
    let text = "";
    xvfb.stdio[3].on("data", data => {
      text += data;
      if (text.endsWith("\n")) resolve(text.trim());
    });
  });
  // Without these, Electron could still pick the desktop's own session.
  return {DISPLAY: ":" + number, XAUTHORITY: undefined, WAYLAND_DISPLAY: undefined, XDG_SESSION_TYPE: "x11"};
}
