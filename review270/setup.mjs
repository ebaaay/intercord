import * as L from "./lib.mjs";
export const { C, WS, call, delay, log, login, memberId, post, nonce, stats, pct } = L;
export { L };
await L.startGateway();
export const owner = await login(0), probe = await login(1);
L.must(await L.channels(owner)); L.must(await L.roles(owner, 1, [memberId(1)]));
export const tokens = await L.pool(Array.from({ length: 100 }, (_, i) => 2 + i), 8, n => login(n));
export const turns = async () => JSON.parse((await L.ask("turns")).slice(6));
export const open = async (t, ch) => { for (;;) { const w = await new WS(t).open().catch(() => null); if (w && w.closed === null) { if (ch) { w.send({ op: "watch", channel: ch }); if (!await w.wait(f => f.op === "watching", 60000)) throw new Error("no watching"); } return w; } await delay(200); } };
export const say = async (t, ch) => { for (;;) { const r = await post(t, ch); if (r.status === 200) return r; await delay(r.status === 429 ? 1100 : 200); } };
export async function heard(ws, ch, t, limit = 60000) { ws.forEach(w => { w.frames.length = 0; }); await say(t, ch); const t0 = performance.now(); const a = await Promise.all(ws.map(w => w.wait(f => f.op === "message" && f.channel === ch, limit))); return a.map(f => f ? Math.round(f.at - t0) : null); }
export const mine = [await open(probe, "other"), await open(owner, "other")];
const base = []; for (let i = 0; i < 4; i++) { base.push(...await heard(mine, "other", owner)); await delay(700); }
log("baseline_small_channel_ms", base);
