import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import { createInterface } from "node:readline";
export const delay = ms => new Promise(r => setTimeout(r, ms));
export const ID = "0194ad36-298f-7b7a-aee5-a860e50fef23", C = "/v1/communities/" + ID, ORIGIN = "https://intercord.test";
const ISS = "https://id.intercord.test";
const dir = process.env.R270_DIR;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
writeFileSync(dir + "/public", publicKey.export({ format: "der", type: "spki" }).subarray(-32), { mode: 0o400 });
writeFileSync(dir + "/admission", randomBytes(32), { mode: 0o400 });
export const b64 = b => Buffer.from(b).toString("base64url");
export const memberId = n => "m_" + b64(createHash("sha256").update("member" + n).digest());
export let port, gw, lines = [];
const waiting = [];
import net from "node:net";
export const must = r => { if (r.status >= 300) throw new Error("setup " + r.status + JSON.stringify(r.body)); return r; };
export async function startGateway() {
  const free = await new Promise(ok => { const n = net.createServer().listen(0, "127.0.0.1", () => { const p = n.address().port; n.close(() => ok(p)); }); });
  gw = spawn("elixir", ["-pa", "_build/dev/lib/*/ebin", "review270/gateway.exs"], {
    env: { ...process.env, R270_PORT: String(free), INTERCORD_MEMBERSHIP: "1", INTERCORD_MEMBER_STORE: process.env.R270_WORKER, INTERCORD_ID_ISSUER: ISS,
      INTERCORD_ID_PUBLIC_KEY_FILE: dir + "/public", INTERCORD_MEMBER_KEY_FILE: dir + "/admission", ERL_CRASH_DUMP: "/dev/null",
      INTERCORD_ATTACHMENT_MAX_BYTES: "1048576", INTERCORD_ATTACHMENT_MAX_FILES: "2" },
    stdio: ["pipe", "pipe", "inherit"] });
  createInterface({ input: gw.stdout }).on("line", l => { const w = waiting.shift(); w ? w(l) : lines.push(l); });
  gw.on("exit", c => { if (c) { console.log("R270 gateway exit", c); process.exit(1); } });
  const l = await nextLine(60000);
  port = Number(/^ready (\d+)$/.exec(l)[1]);
  for (let i = 0; i < 100; i++) { const r = await call("GET", C).catch(() => null); if (r?.status === 200) return r.body; await delay(100); }
  throw new Error("gateway not ready");
}
function nextLine(ms = 20000) { return new Promise((ok, no) => { const t = setTimeout(() => no(new Error("no line")), ms); const f = l => { clearTimeout(t); ok(l); }; lines.length ? f(lines.shift()) : waiting.push(f); }); }
export async function ask(line) { gw.stdin.write(line + "\n"); return nextLine(); }
export async function stats() { return JSON.parse((await ask("stats")).slice(6)); }
export async function stopGateway(sig) { const d = new Promise(r => gw.on("exit", r)); sig ? gw.kill(sig) : gw.stdin.write("stop\n"); await d; }
const agent = new http.Agent({ keepAlive: true, maxSockets: 1500 });
export function call(method, path, token, body, extra = {}, raw) {
  return new Promise((ok, no) => {
    const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const headers = { host: "intercord.test", "x-forwarded-proto": "https", ...extra };
    if (token) headers.authorization = "Bearer " + token;
    if (data !== undefined) { headers["content-type"] ??= "application/json"; headers["content-length"] = Buffer.byteLength(data); }
    const t0 = performance.now();
    const q = http.request({ host: "127.0.0.1", port, agent: process.env.R270_CLOSE ? false : agent, method, path, headers, timeout: 20000 }, r => {
      const c = []; r.on("data", d => c.push(d)); r.on("end", () => { let b = Buffer.concat(c).toString(); try { b = JSON.parse(b); } catch {} ok({ status: r.statusCode, headers: r.headers, body: b, ms: performance.now() - t0 }); });
    });
    q.on("timeout", () => q.destroy(new Error("timeout"))); q.on("error", no); q.end(data);
  });
}
function proof(n, intent) {
  const now = Date.now();
  const p = b64(JSON.stringify({ iss: ISS, aud: ORIGIN, community_id: ID, discord_id: String(810000000000000000n + BigInt(n)), sub: memberId(n), jti: b64(randomBytes(32)), iat: now, exp: now + 110000, intent }));
  return "icp2." + p + "." + b64(sign(null, Buffer.from("icp2." + p), privateKey));
}
export async function login(n) {
  for (let i = 0; i < 40; i++) {
    let r = await call("POST", C + "/membership/resume", null, { proof: proof(n, "join") });
    if (r.status === 200 && r.body.state === "inactive") r = await call("POST", C + "/membership/join", null, { admission: r.body.admission, revision: r.body.revision });
    if (r.status === 200 && r.body.credential) return r.body.credential;
    if (r.status !== 503 && !(r.status === 403 && i < 5)) throw new Error("login " + r.status + JSON.stringify(r.body));
    await delay(100);
  }
  throw new Error("login gave up");
}
export class WS {
  constructor(token) { this.token = token; this.frames = []; this.closed = null; this.closedAt = null; this.on = null; }
  open(query = "") {
    return new Promise((ok, no) => {
      const q = http.request({ host: "127.0.0.1", port, path: C + "/channels/live" + query, headers: { host: "intercord.test", "x-forwarded-proto": "https", authorization: "Bearer " + this.token, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64") } });
      q.on("response", r => { r.resume(); no(new Error("ws " + r.statusCode)); }); q.on("error", no);
      q.on("upgrade", (_, s, head) => {
        this.s = s; let buf = head; setTimeout(() => { if (this.closed === null) { this.beat = setInterval(() => this.closed === null ? this.send({ op: "ping" }) : clearInterval(this.beat), 15000); this.send({ op: "ping" }); } }, 2000 + Math.random() * 13000); s.setNoDelay(true);
        const eat = () => { while (buf.length >= 2) {
          const op = buf[0] & 15; let n = buf[1] & 127, o = 2; if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; }
          if (buf.length < o + n) return; const d = buf.subarray(o, o + n); buf = buf.subarray(o + n);
          if (op === 1) { const f = JSON.parse(d); f.at = performance.now(); if (f.op !== "pong") this.frames.push(f); this.on?.(f); if (f.op === "ready") ok(this); }
          else if (op === 8) { this.closed = n >= 2 ? d.readUInt16BE(0) : 0; this.closedAt = performance.now(); s.destroy(); this.on?.({ op: "close", code: this.closed }); ok(this); }
        } };
        s.on("data", d => { buf = Buffer.concat([buf, d]); eat(); }); s.on("error", () => {}); s.on("close", () => { if (this.closed === null) { this.closed = -1; this.closedAt = performance.now(); this.on?.({ op: "close", code: -1 }); } }); eat();
      }); q.end();
    });
  }
  send(o) { if (this.closed !== null || !this.s) return; const d = Buffer.from(typeof o === "string" ? o : JSON.stringify(o)); const h = d.length < 126 ? Buffer.from([0x81, 0x80 | d.length, 0, 0, 0, 0]) : Buffer.from([0x81, 0x80 | 126, d.length >> 8, d.length & 255, 0, 0, 0, 0]); this.s.write(Buffer.concat([h, d])); }
  async wait(f, ms = 8000) { const end = performance.now() + ms; for (;;) { const i = this.frames.findIndex(f); if (i >= 0) return this.frames.splice(i, 1)[0]; if (performance.now() > end) return null; await delay(3); } }
  close() { clearInterval(this.beat); this.s?.destroy(); }
}
export const pct = (a, ...p) => { a = [...a].sort((x, y) => x - y); return Object.fromEntries(p.map(q => ["p" + q, a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(a.length * q / 100))]) : null])); };
export const log = (k, v) => console.log("R270 " + k + " " + JSON.stringify(v));
export async function pool(items, n, f) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await f(items[k], k); } })); return out; }
export const nonce = () => randomBytes(9).toString("hex");
export const post = (t, ch, content = "text " + nonce(), extra = {}) => call("POST", `${C}/channels/${ch}/messages`, t, { content, nonce: nonce(), ...extra });
export const roles = (owner, revision, staff, extraDeny = []) => call("PUT", C + "/roles", owner, { revision,
  roles: [{ id: "everyone", name: "@everyone", position: 0, color: null, hoist: false, permissions: "68608" }, { id: "staff", name: "Staff", position: 1, color: null, hoist: false, permissions: "8192" }],
  assignments: staff.map(m => ({ member: m, generation: 1, roleIds: ["staff"] })),
  channels: [{ id: "general", overwrites: [] }, { id: "other", overwrites: [] }, { id: "hidden", overwrites: [{ type: "role", id: "everyone", generation: null, allow: "0", deny: "1024" }, { type: "role", id: "staff", generation: null, allow: "1024", deny: "0" }] }, { id: "help", overwrites: [] }] });
export const channels = owner => call("PUT", C + "/channels", owner, { revision: 0, channels: ["general", "other", "hidden"].map((id, position) => ({ id, name: id, type: "text", parentId: null, position, topic: null, slowmode: 0 })).concat([{ id: "help", name: "help", type: "forum", parentId: null, position: 3, topic: null, slowmode: 0, forum: { guidelines: "Be kind.", tags: [{ id: "bug", name: "Bug", required: false, restricted: false }] } }]) });
