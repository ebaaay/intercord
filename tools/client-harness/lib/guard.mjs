/* global window, document -- evaluated in the page */
import {openDiscord} from "./session.mjs";

// Tries every way out of the page that has once been missed. Each must end in a recorded violation.
const worker = (kind, code) => `new Promise(resolve => {
  const worker = new ${kind}(URL.createObjectURL(new Blob([${JSON.stringify(code)}])));
  (worker.port ?? worker).onmessage = resolve;
  setTimeout(resolve, 5000);
})`;
// Each route has its own trace. A late retry of one must not count for the next.
export const routes = [
  ["a request in the page", /discord\.com\/guard\/page /, 'fetch("https://discord.com/guard/page").catch(() => {})'],
  ["a WebSocket in the page", /guard-page\.example/, 'new Promise(resolve => { new WebSocket("wss://guard-page.example/").onclose = resolve; })'],
  ["a WebSocket in a worker", /^Direct request GET https:\/\/guard-worker\.example\/$/, worker("Worker", 'new WebSocket("wss://guard-worker.example/").onclose = () => postMessage(1)')],
  ["a WebSocket to an address in a worker", /^Direct request GET https:\/\/192\.0\.2\.7:8443\/$/, worker("Worker", 'new WebSocket("wss://192.0.2.7:8443/").onclose = () => postMessage(1)')],
  ["a request in a shared worker", /^Direct request GET https:\/\/guard-shared\.example\/$/, worker("SharedWorker",
    'onconnect = event => fetch("https://guard-shared.example/", {mode: "no-cors"}).catch(() => {}).then(() => event.ports[0].postMessage(1))')],
  // Before WebTransport, because both could otherwise end in a UDP packet.
  ["WebRTC", /RTCPeerConnection was used/, '(() => { try { new RTCPeerConnection(); } catch {} })()'],
  ["WebTransport", /^Direct UDP packet$/,
    'Promise.race([new WebTransport("https://guard.example:4433/").ready.catch(() => {}), new Promise(resolve => setTimeout(resolve, 3000))])']
];

// Tried together, because the session ends with them.
export const lastRoutes = [
  // The page is gone when this is sent, so Playwright never sees it.
  ["a beacon while leaving", /^Direct request POST https:\/\/discord\.com\/guard\/beacon$/,
    'void addEventListener("pagehide", () => navigator.sendBeacon("https://discord.com/guard/beacon", "x"))'],
  ["a request just before the end", /discord\.com\/guard\/late /, 'void setTimeout(() => fetch("https://discord.com/guard/late").catch(() => {}), 300)']
];

export async function checkGuard({assets, build, onSession}) {
  const session = await openDiscord({assets, build, onSession, start: "login"});
  const silent = [];
  try {
    await session.page.waitForFunction(() => document.body && window.Vencord, undefined, {timeout: 45_000});
    const seen = trace => [...session.violations].some(text => trace.test(text));
    const check = (name, trace) => {
      if (!seen(trace)) silent.push(`${name} left no trace. Recorded: ${[...session.violations].join(", ") || "nothing"}`);
    };
    for (const [name, trace, code] of routes) {
      session.violations.clear();
      await session.page.evaluate(code);
      for (let wait = 0; wait < 30 && !seen(trace); wait++) await new Promise(resolve => setTimeout(resolve, 100));
      check(name, trace);
    }
    session.violations.clear();
    for (const [, , code] of lastRoutes) await session.page.evaluate(code);
    await session.finish();
    for (const [name, trace] of lastRoutes) check(name, trace);
  } finally {
    await session.close();
  }
  return silent;
}
