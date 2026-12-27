import { C, call, delay, heard, L, log, mine, open, owner, probe, tokens, turns, WS } from "./setup.mjs";
const frame = o => { const d = Buffer.from(JSON.stringify(o)); return Buffer.concat([Buffer.from([0x81, 0x80 | d.length, 0, 0, 0, 0]), d]); };
const pings = Buffer.concat(Array.from({ length: 200 }, () => frame({ op: "ping" })));
for (const watch of [false, true]) for (const k of [4, 16]) {
  const ws = await L.pool(Array.from({ length: k }), 4, () => open(tokens[7])); let go = true;
  // Each socket always has pings waiting, and with `watch` always wants a turn.
  ws.forEach((w, i) => { let left = 0, j = i; const more = () => { if (!go || w.closed !== null) return; left += 200; w.s.write(watch ? Buffer.concat([frame({ op: "watch", channel: j++ % 2 ? "general" : "other" }), pings]) : pings); }; w.on = f => { if (f.op === "pong" && --left === 100) more(); }; more(); });
  await delay(5000); const got = []; for (let i = 0; i < 3; i++) got.push(...await heard(mine, "other", owner));
  const reads = []; for (let i = 0; i < 10; i++) { const r = await call("GET", C + "/channels/other/messages", probe); reads.push(r.status + ":" + Math.round(r.ms)); }
  log("H_" + (watch ? "watching_" : "only_pings_") + k + "_sockets_of_one_member", { heard: got, reads, closed: ws.filter(w => w.closed !== null).length, q: await turns() }); go = false; ws.forEach(w => w.close()); await delay(1500);
}
await L.stopGateway(); process.exit(0);
