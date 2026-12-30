// Decides what may leave the machine. Node fetches the few permitted URLs without the page's headers,
// cookies or token and hands the bytes back. Chromium's own connections end at trap.mjs, which records
// them, and WebRTC is refused in the page and barred from direct UDP. See session.mjs.

import {randomUUID} from "node:crypto";
import {mkdir, readFile, rename, writeFile} from "node:fs/promises";
import {dirname, extname, join} from "node:path";

const types = {
  ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png",
  ".wasm": "application/wasm"
};
const discordHost = /(?:^|\.)(?:discord\.(?:com|gg|media|dev|gift|new|status)|discordapp\.(?:com|net|io)|discordstatus\.com|dis\.gd|discordsays\.com|discordcdn\.com)$/;
export const appDocument = "https://discord.com/app";

export function buildNumber(html) {
  return html.toString().match(/"BUILD_NUMBER":"(\d+)"/)?.[1];
}

export function isDiscord(url) {
  return discordHost.test(new URL(url).hostname);
}

// Requests the client makes on every start. They are answered locally with 404 and never sent.
const background = [
  /^https:\/\/discord\.com\/cdn-cgi\/challenge-platform\//,
  /^https:\/\/discord\.com\/assets\/version\.(?:stable|ptb|canary)\.json\?_=\d+$/,
  /^https:\/\/cdn\.discordapp\.com\/(?:assets\/content|changelogs|detectables|bad-domains)\/[\w./-]+(?:\?x=\d+)?$/,
  /^https:\/\/badges\.vencord\.dev\/badges\.json$/
];

// A community member's picture, in the one form in which the plugin asks for it.
export const memberPicture = /^https:\/\/cdn\.discordapp\.com\/avatars\/\d+\/(?:a_)?[0-9a-f]{32}\.png\?size=80$/;

// document and asset: fetched from Discord. local: answered here. page: made in the browser.
// Everything else is blocked and fails the run.
export function classify(method, address, resourceType, member = false) {
  const url = new URL(address);
  if (url.protocol === "data:" || url.protocol === "blob:") return "page";
  if (url.protocol !== "https:" || url.port) return "blocked";
  if (isDiscord(address) && /^\/api\//.test(url.pathname)) return "local";
  if (method === "GET" && background.some(pattern => pattern.test(address))) return "local";
  // The member sign-out path opens Discord User Settings, which probes for build overrides.
  if (member && method === "GET" && address === "https://discord.com/__development/build_overrides") return "local";
  if (member && method === "GET" && memberPicture.test(address)) return "local";
  if (method !== "GET" || url.host !== "discord.com") return "blocked";
  if (resourceType === "document" && /^\/(?:app|login|channels\/(?:@me|\d+(?:\/\d+)?))$/.test(url.pathname) && !url.search) return "document";
  return /^\/assets\/[\w.-]+(?:\/[\w.-]+)*$/.test(url.pathname) && !url.search ? "asset" : "blocked";
}

async function store(file, body) {
  const partial = `${file}.${randomUUID()}`;
  await mkdir(dirname(file), {recursive: true});
  await writeFile(partial, body);
  await rename(partial, file);
}

// One copy per run. Scenarios then share a single Discord build, and Discord sees each asset once.
export class Assets {
  #entries = new Map();
  requests = [];

  // Discord's release channels differ only in the start page. It names the scripts, which every host serves.
  constructor(directory, channel = "stable") {
    this.directory = directory;
    this.channelHost = channel === "stable" ? "discord.com" : channel + ".discord.com";
  }

  get(address) {
    // The document is the same for every route. Never put a route, even an invented one, on the wire.
    let entry = this.#entries.get(address);
    if (!entry) {
      entry = this.#fetch(address);
      this.#entries.set(address, entry);
      entry.catch(() => this.#entries.delete(address));
    }
    return entry;
  }

  async #fetch(address) {
    if (address !== appDocument && classify("GET", address) !== "asset") throw new Error("Refused to fetch " + address);
    // Discord puts a content hash in these names, so a stored copy cannot go stale.
    const name = address.slice(address.lastIndexOf("/") + 1);
    const file = this.directory && /^(?:[\w-]+\.)?[0-9a-f]{16,}\.(?:js|css|woff2|svg|png|wasm)$/.test(name) ? join(this.directory, name) : undefined;
    const stored = file && await readFile(file).catch(() => undefined);
    if (stored) return {status: 200, body: stored, contentType: types[extname(name)]};
    this.requests.push(address);
    let failure;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const source = address === appDocument ? address.replace("discord.com", this.channelHost) : address;
        const response = await fetch(source, {redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000)});
        let body = Buffer.from(await response.arrayBuffer());
        // The page itself always runs as discord.com here.
        if (source !== address) body = Buffer.from(body.toString().replaceAll(this.channelHost, "discord.com"));
        if (response.status === 200) {
          if (file) await store(file, body);
          return {status: 200, body, contentType: response.headers.get("content-type") ?? "application/octet-stream"};
        }
        failure = new Error(`Discord answered ${response.status} for ${address}`);
        if (response.status < 500 && response.status !== 429) break;
      } catch (error) {
        failure = new Error(`Could not fetch ${address}: ${error.cause?.message ?? error.message}`);
      }
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
    throw failure;
  }
}
