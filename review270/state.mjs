import { C, call, delay, L, log, mine, open, owner, post, probe, say, tokens, turns } from "./setup.mjs";
// E. Sockets that change channel at random must end in the right state and hear only of their own channel.
{ const ws = await L.pool(Array.from({ length: 60 }, (_, i) => tokens[i]), 8, t => open(t, "general")); const end = performance.now() + 8000; const last = new Map();
  while (performance.now() < end) { const w = ws[Math.floor(Math.random() * 60)]; const ch = [null, "general", "other"][Math.floor(Math.random() * 3)]; w.send({ op: "watch", channel: ch }); if (Math.random() < .05) post(tokens[Math.floor(Math.random() * 90)], Math.random() < .5 ? "general" : "other"); await delay(4); }
  ws.forEach((w, i) => { last.set(w, i % 2 ? "general" : "other"); w.send({ op: "watch", channel: last.get(w) }); }); await delay(8000);
  const right = ws.filter(w => w.frames.filter(f => f.op === "watching").at(-1)?.channel === last.get(w)).length;
  ws.forEach(w => { w.frames.length = 0; }); await say(owner, "general"); await say(owner, "other"); await delay(6000);
  const ok = ws.filter(w => { const m = w.frames.filter(f => f.op === "message"); return m.length === 1 && m[0].channel === last.get(w); }).length;
  log("E_random_switching", { right, ok, of: 60, closed: ws.filter(w => w.closed !== null).length, q: await turns() }); ws.forEach(w => w.close()); }
// F. The first review's findings 1 to 3 on the real worker.
{ await delay(1500); const w = mine[0]; const codes = {}; let last; for (let i = 0; i < 14; i++) { last = await post(tokens[50], "other"); codes[last.status] = (codes[last.status] ?? 0) + 1; }
  await delay(1500); w.frames.length = 0; const again = []; for (let i = 0; i < 5; i++) again.push((await post(tokens[50], "other")).status); await delay(1500);
  log("F_rate_limited", { codes, wait: last.headers["retry-after"], body: last.body, again, notices: w.frames.filter(f => f.op === "message").length }); }
{ const h = await open(probe, "hidden"); h.frames.length = 0; const t0 = performance.now(); L.must(await L.roles(owner, 2, [])); const u = await h.wait(f => f.op === "unwatched", 5000); const at = u && Math.round(u.at - t0); await delay(1000); h.frames.length = 0; await say(owner, "hidden"); await delay(1500); log("F_hidden_channel", { unwatched_after_role_change_ms: at, later_frames: h.frames.length }); }
{ const w = await open(tokens[60], "general"); const r = await call("DELETE", C + "/membership/session", tokens[60]); await delay(300); log("F_signed_out", { status: r.status, closed: w.closed }); }
{ const w = await open(tokens[61]); let n = 0; const end = performance.now() + 5000; w.on = f => { if (f.op === "unwatched") { n++; if (performance.now() < end) w.send({ op: "watch", channel: "hidden" }); } }; w.send({ op: "watch", channel: "hidden" }); await delay(5200); log("F_refused_loop", { checks_per_s: n / 5 }); }
await L.stopGateway(); process.exit(0);
