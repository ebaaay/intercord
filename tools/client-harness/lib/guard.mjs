/* global window, document -- evaluated in the page */
import {openDiscord} from "./session.mjs";

// Tries every way out of the page that has once been missed. Each must end in a recorded violation.
const worker = (kind, code) => `new Promise(resolve => {
  const worker = new ${kind}(URL.createObjectURL(new Blob([${JSON.stringify(code)}])));
  (worker.port ?? worker).onmessage = resolve;
  setTimeout(resolve, 5000);
})`;
const routes = {
  "a request in the page": 'fetch("https://discord.com/guard/page").catch(() => {})',
  "a WebSocket in the page": 'new Promise(resolve => { new WebSocket("wss://guard-page.example/").onclose = resolve; })',
  "a WebSocket in a worker": worker("Worker", 'new WebSocket("wss://guard-worker.example/").onclose = () => postMessage(1)'),
  "a WebSocket to an address in a worker": worker("Worker", 'new WebSocket("wss://192.0.2.7:8443/").onclose = () => postMessage(1)'),
  "a request in a shared worker": worker("SharedWorker",
    'onconnect = event => fetch("https://guard-shared.example/", {mode: "no-cors"}).catch(() => {}).then(() => event.ports[0].postMessage(1))'),
  "WebTransport": 'Promise.race([new WebTransport("https://guard.example:4433/").ready.catch(() => {}), new Promise(resolve => setTimeout(resolve, 3000))])',
  "WebRTC": '(() => { try { new RTCPeerConnection(); } catch {} })()',
  "a request just before the end": 'void setTimeout(() => fetch("https://discord.com/guard/late").catch(() => {}), 300)'
};

export async function checkGuard({assets, build}) {
  const session = await openDiscord({assets, build, start: "login"});
  const silent = [];
  let finished = false;
  try {
    await session.page.waitForFunction(() => document.body && window.Vencord, undefined, {timeout: 45_000});
    for (const [name, code] of Object.entries(routes)) {
      session.violations.clear();
      await session.page.evaluate(code);
      if (name === "a request just before the end") {
        await session.finish();
        finished = true;
      } else for (let wait = 0; wait < 30 && !session.violations.size; wait++) await new Promise(resolve => setTimeout(resolve, 100));
      if (!session.violations.size) silent.push(name + " left no trace");
    }
  } finally {
    if (!finished) await session.finish();
  }
  return silent;
}
