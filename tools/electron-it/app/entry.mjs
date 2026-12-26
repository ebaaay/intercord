// Electron answers an uncaught error with a dialog on the desktop. Listen first, then load the bed.
import {app} from "electron";
import {report} from "./config.mjs";

function crash(error) {
  try {
    report({error: error?.stack ?? String(error)});
  } finally {
    app.exit(1);
  }
}
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

try {
  // Electron holds back `ready` until this finishes, so an early picker still loads before the host.
  await import("./main.mjs");
} catch (error) {
  crash(error);
}
