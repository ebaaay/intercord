import { C, call, delay, heard, L, log, mine, open, owner, tokens, turns } from "./setup.mjs";
import { spawn } from "node:child_process";
// C. One socket sends `watch` and a burst of pings in one packet, and holds the turn while it answers them.
const frame = o => { const d = Buffer.from(JSON.stringify(o)); return Buffer.concat([Buffer.from([0x81, 0x80 | d.length, 0, 0, 0, 0]), d]); };
for (const pings of [100, 500, 3000]) { const evil = await open(tokens[8], "general"); await delay(700);
  evil.s.write(Buffer.concat([frame({ op: "watch", channel: "other" }), ...Array.from({ length: pings }, () => frame({ op: "ping" }))]));
  await delay(30); const s0 = await turns(); const got = await heard(mine, "other", owner, 60000);
  log("C_ping_burst_" + pings, { heard: got, held_at_start: s0, evil_closed: evil.closed }); evil.close(); await delay(1500); }
// D. A client that stops reading. Needs a small receive window, so Python.
const evil = spawn("python3", ["review270/stall.py", String(L.port), tokens[9], C], { stdio: ["ignore", "pipe", "inherit"] });
let out = ""; evil.stdout.on("data", d => { out += d; });
const end = Date.now() + 75000; while (Date.now() < end) { await delay(1000); const got = await heard(mine, "other", owner, 45000); if (got.some(ms => ms === null || ms > 1000)) log("D_stalled_reader_delays", { heard: got, q: await turns(), out: out.trim().split("\n").at(-1) }); }
evil.kill(); log("D_end", { out: out.trim().split("\n").slice(-3) }); await delay(500); log("D_after", await heard(mine, "other", owner));
await L.stopGateway(); process.exit(0);
