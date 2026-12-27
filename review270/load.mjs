import * as L from "./lib.mjs";
const { C, WS, call, delay, log, login, memberId, post, nonce, stats, pct } = L;
const N = Number(process.env.R270_N ?? 1000), MEMBERS = 240;
await L.startGateway();
let owner = await login(0); const probe = await login(1); L.must(await L.channels(owner)); L.must(await L.roles(owner, 1, [memberId(1)]));
for (let i = 0; i < 60; i++) { const r = await post(i % 2 ? owner : probe, i % 4 < 2 ? "general" : "other", "x".repeat(200)); if (r.status === 429) await delay(1100); }
let t0 = performance.now();
const tokens = await pool0(Array.from({ length: N }, (_, i) => 2 + i % MEMBERS)); async function pool0(a) { return L.pool(a, 8, n => login(n)); }
log("logins", { n: tokens.length, s: (performance.now() - t0) / 1000 }); await stats();
const one = async (name, f) => { const s0 = await stats(); const t = performance.now(); const r = await f(); const wall = performance.now() - t; const s = await stats(); log(name, { ...r, wall_ms: Math.round(wall), worker_busy: Math.round(s.busy_ms / wall * 100) + "%", stats: s }); };
// The probe is an ordinary member: posts and reads while others are served.
function prober(ms) { const lat = [], codes = {}; const end = performance.now() + ms; const run = (async () => { let i = 0; while (performance.now() < end) { const r = await call("GET", `${C}/channels/other/messages`, probe).catch(e => ({ status: String(e.message), ms: 0 })); codes[r.status] = (codes[r.status] ?? 0) + 1; if (r.status === 200) lat.push(r.ms); await delay(20); } })(); return run.then(() => ({ probe: { codes, ...pct(lat, 50, 95, 99) } })); }
await one("idle", async () => prober(3000));
t0 = performance.now(); let refused = 0;
const socks = await L.pool(tokens, 16, async t => { for (let i = 0; i < 30; i++) { const w = await new WS(t).open().catch(() => null); if (w && w.closed === null) return w; refused++; await delay(200); } return null; });
log("connect", { ok: socks.filter(Boolean).length, refused, s: (performance.now() - t0) / 1000, stats: await stats() });
const live = socks.filter(Boolean);
await one("watch_all_at_once", async () => { const t = performance.now(); live.forEach(w => w.send({ op: "watch", channel: "general" })); const a = await Promise.all(live.map(w => w.wait(f => f.op === "watching" || f.op === "unwatched", 30000))); return { answered: a.filter(Boolean).length, ...pct(a.filter(Boolean).map(f => f.at - t), 50, 95, 100) }; });
const mine = await post(owner, "general", "edit me"); await delay(7000);
async function editOnce(read) {
  live.forEach(w => { w.frames.length = 0; }); const got = [], done = [], codes = {}; let tries = 0;
  const t = performance.now();
  const jobs = live.map(w => new Promise(ok => { w.on = async f => { if (f.op === "close") { w.on = null; codes["ws" + f.code] = (codes["ws" + f.code] ?? 0) + 1; return ok(); } if (f.op !== "message") return; w.on = null; got.push(f.at - t); if (read) for (;;) { tries++; const r = await call("GET", `${C}/channels/general/messages?since=0`, w.token).catch(() => ({ status: "x" })); codes[r.status] = (codes[r.status] ?? 0) + 1; if (r.status === 200) break; await delay(4000); } done.push(performance.now() - t); ok(); }; }));
  const p = prober(6000);
  const e = await call("PATCH", `${C}/channels/general/messages/${mine.body.id}`, owner, { content: "v" + nonce(), nonce: nonce() });
  await Promise.race([Promise.all(jobs), delay(40000)]); live.forEach(w => { w.on = null; });
  return { edit: [e.status, Math.round(e.ms)], noticed: got.length, notice_ms: pct(got, 50, 95, 99, 100), read_ms: pct(done, 50, 95, 100), codes, tries, ...await p };
}
await one("one_edit_notices_only", () => editOnce(false)); await delay(1000);
await one("one_edit_with_reads", () => editOnce(true)); await delay(1000);
if (process.env.R270_QUICK) { await L.stopGateway(); process.exit(0); }
// Busy channel: about five changes a second for 20 s, real clients read once per notice, at most one read at a time.
await one("busy_channel_20s", async () => {
  const codes = {}, pcodes = {}, reads = []; let n = 0, notices = 0, stop = false;
  live.forEach(w => { let busy = false, again = false; w.on = f => { if (f.op === "close") { codes["ws" + f.code] = (codes["ws" + f.code] ?? 0) + 1; w.on = null; return; } if (f.op !== "message") return; notices++; if (busy) { again = true; return; } const go = async () => { busy = true; again = false; const r = await call("GET", `${C}/channels/general/messages?since=0`, w.token).catch(() => ({ status: "x", ms: 0 })); codes[r.status] = (codes[r.status] ?? 0) + 1; if (r.status === 200) reads.push(r.ms); busy = false; if (again && !stop) go(); }; go(); }; });
  const pr = prober(20000), lat = [];
  const end = performance.now() + 20000; while (performance.now() < end) { const r = await post(tokens[n++ % MEMBERS], "general", "busy"); pcodes[r.status] = (pcodes[r.status] ?? 0) + 1; lat.push(r.ms); await delay(Math.max(0, 200 - r.ms)); }
  stop = true; await delay(6000); live.forEach(w => { w.on = null; }); return { posts: pcodes, post_ms: pct(lat, 50, 95, 100), notices, reads: codes, read_ms: pct(reads, 50, 95, 100), ...await pr };
});
await delay(3000);
await one("watch_loop_allowed_1_socket", async () => { const w = live.find(x => x.closed === null); if (!w) return {}; let answers = 0, i = 0; const p = prober(5000); const end = performance.now() + 5000; w.on = f => { if (f.op === "watching") answers++; }; while (performance.now() < end) { for (let k = 0; k < 50; k++) w.send({ op: "watch", channel: i++ % 2 ? "general" : "other" }); await delay(5); } w.on = null; return { sent: i, answers, ...await p }; });
for (const k of [1, 4, 16]) await one(`watch_loop_denied_${k}_sockets_of_one_member`, async () => { const ws = live.filter(x => x.closed === null).slice(-k); let n = 0; const end = performance.now() + 5000; const p = prober(5000); ws.forEach(w => { w.on = f => { if (f.op === "unwatched") { n++; if (performance.now() < end) w.send({ op: "watch", channel: "hidden" }); } }; w.send({ op: "watch", channel: "hidden" }); }); await delay(5000); const r = await p; ws.forEach(w => { w.on = null; }); return { checks_per_s: n / 5, ...r }; });
await one("ping_loop_16_sockets", async () => { const ws = live.filter(x => x.closed === null).slice(-16); let n = 0; const end = performance.now() + 5000; const p = prober(5000); ws.forEach(w => { w.on = f => { if (f.op === "pong") { n++; if (performance.now() < end) w.send({ op: "ping" }); } }; w.send({ op: "ping" }); }); await delay(5000); const r = await p; ws.forEach(w => { w.on = null; }); return { pings_per_s: n / 5, ...r }; });
await one("http_read_loop_16", async () => { let n = 0; const codes = {}; const p = prober(5000); const end = performance.now() + 5000; await Promise.all(Array.from({ length: 16 }, async () => { while (performance.now() < end) { const r = await call("GET", `${C}/channels/general/messages`, tokens[3]); codes[r.status] = (codes[r.status] ?? 0) + 1; n++; } })); return { reads_per_s: n / 5, codes, ...await p }; });
// 40 members edit their own message at the limit (one a second each).
await one("edits_at_limit_40_members_10s", async () => {
  const own = await L.pool(tokens.slice(0, 40), 4, async t => { for (;;) { const r = await post(t, "general", "mine"); if (r.status === 200) return r.body.id; await delay(1000); } });
  const codes = {}, lat = []; let notices = 0; live.forEach(w => { w.on = f => { if (f.op === "message") notices++; }; }); const p = prober(10000); const end = performance.now() + 10000;
  await Promise.all(own.map(async (id, i) => { while (performance.now() < end) { const r = await call("PATCH", `${C}/channels/general/messages/${id}`, tokens[i], { content: nonce(), nonce: nonce() }); codes[r.status] = (codes[r.status] ?? 0) + 1; lat.push(r.ms); await delay(Math.max(0, 1000 - r.ms)); } }));
  live.forEach(w => { w.on = null; }); return { codes, edit_ms: pct(lat, 50, 95, 100), notices, ...await p };
});
log("still_open", { open: live.filter(w => w.closed === null).length, codes: live.reduce((a, w) => { if (w.closed !== null) a[w.closed] = (a[w.closed] ?? 0) + 1; return a; }, {}) });
await L.stopGateway(); process.exit(0);
