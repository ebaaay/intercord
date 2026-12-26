/* global document, window, ImageCapture, OffscreenCanvas */
import {createSharing} from "/picker/page.mjs";

// Record the real browser calls and every track below the picker's code, so it cannot hide one.
const calls = {getUserMedia: 0, getDisplayMedia: 0};
const tracks = [];
for (const name of Object.keys(calls)) {
  const original = navigator.mediaDevices[name].bind(navigator.mediaDevices);
  navigator.mediaDevices[name] = async (...args) => {
    calls[name]++;
    const stream = await original(...args);
    tracks.push(...stream.getTracks());
    return stream;
  };
}

const sharing = createSharing(window.native);
const outcomes = [];
let stops = 0;
const states = () => tracks.map(track => track.readyState);
const actions = {
  microphone: () => sharing.microphone(),
  camera: () => sharing.camera(),
  screen: event => sharing.screen(event),
  // Another script on the page that asks for the screen without the stand-in.
  raw: () => navigator.mediaDevices.getDisplayMedia({video: true})
};
for (const [id, action] of Object.entries(actions)) {
  document.getElementById(id).addEventListener("click", async event => {
    try {
      const [track] = (await action(event)).getTracks();
      window.bed.last = track;
      outcomes.push({id, kind: track.kind, label: track.label, surface: track.getSettings().displaySurface ?? null});
    } catch (error) {
      outcomes.push({id, error: error.name});
    }
  });
}
document.getElementById("stop").addEventListener("click", () => {
  sharing.stop();
  stops++;
});
// Registered after the picker's code, so it reports what that code left behind.
window.addEventListener("pagehide", () => window.native.hidden(states()));

window.bed = {
  snapshot: () => ({calls: {...calls}, outcomes: [...outcomes], states: states(), stops}),
  arm: () => sharing.arm(),
  // The colour in the middle of the next decoded picture.
  async colour() {
    const bitmap = await new ImageCapture(window.bed.last).grabFrame();
    const context = new OffscreenCanvas(1, 1).getContext("2d");
    context.drawImage(bitmap, bitmap.width / 4, bitmap.height / 4, 1, 1, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  },
  locate: () => new Promise(resolve => navigator.geolocation.getCurrentPosition(
    () => resolve("allowed"), error => resolve(error.code === 1 ? "denied" : "failed " + error.code)
  ))
};
