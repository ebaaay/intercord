import { C, WS, call, delay, heard, L, log, mine, open, owner, post, probe, say, tokens, turns } from "./setup.mjs";
// A. A quiet channel of two while 300 sockets hear of posts in another channel.
{ const big = await L.pool(Array.from({ length: 300 }, (_, i) => tokens[i % 100]), 8, t => open(t, "general"));
  await delay(1500); let go = true; const busy = (async () => { let i = 0; while (go) { await post(tokens[i++ % 100], "general"); await delay(300); } })();
  await delay(12000); const got = []; for (let i = 0; i < 3; i++) got.push(...await heard(mine, "other", owner));
  const q = await turns(); const w = await new WS(tokens[5]).open(); const t0 = performance.now(); w.send({ op: "watch", channel: "other" }); const a = await w.wait(f => f.op === "watching", 60000);
  log("A_small_channel_next_to_a_busy_one_ms", { heard: got, new_watch_answer_ms: a && Math.round(a.at - t0), q }); go = false; await busy; w.close();
  await delay(12000); await say(owner, "general"); await delay(300); const before = await turns(); big.forEach(w => w.close()); await delay(200);
  const got2 = await heard(mine, "other", owner); await delay(300); log("vanish_300_queued_sockets", { before, heard: got2, after: await turns() }); }
// B. One member with many sockets that change channel all the time.
for (const k of [16, 64]) { const ws = await L.pool(Array.from({ length: k }), 8, () => open(tokens[7])); let n = 0, go = true;
  ws.forEach((w, i) => { let j = i; w.on = f => { if (f.op === "watching" && go) { n++; w.send({ op: "watch", channel: j++ % 2 ? "general" : "other" }); } }; w.send({ op: "watch", channel: "general" }); });
  await delay(4000); const got = []; for (let i = 0; i < 3; i++) got.push(...await heard(mine, "other", owner));
  const ans = []; for (let i = 0; i < 4; i++) { const w = await new WS(tokens[20 + i]).open(); const t0 = performance.now(); w.send({ op: "watch", channel: "general" }); const a = await w.wait(f => f.op === "watching", 60000); ans.push(a && Math.round(a.at - t0)); w.close(); }
  log("B_one_member_" + k + "_sockets", { heard: got, answers_for_others_ms: ans, hog_answers: n, q: await turns() }); go = false; ws.forEach(w => w.close()); await delay(1000); }
await L.stopGateway(); process.exit(0);
