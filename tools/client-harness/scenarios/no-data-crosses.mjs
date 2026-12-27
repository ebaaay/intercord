import assert from "node:assert/strict";
import {account} from "../lib/discord.mjs";

export const title = "No Discord credential reaches the operator and no operator data reaches Discord";
// The runner searches all recorded traffic of every scenario. This one also proves that the search
// has something to find, and adds Vencord Web, where the browser itself contacts the operator.
export async function run({client, session, operators: [operator], bridge, openWeb}) {
  await client.discordChannel();
  await client.open();
  await client.write("Private to the operator");
  await client.row("Private to the operator").waitFor();
  await client.openRoom("nintendo");
  assert.ok(operator.received.some(request => request.via === "desktop"), "Operator traffic must be recorded");
  assert.ok(session.frames.some(frame => frame.includes(account.token)), "Gateway traffic must be recorded");
  assert.ok(session.answered.some(request => request.headers.authorization === account.token), "REST traffic must be recorded");
  assert.ok(!JSON.stringify(bridge.calls).includes(account.token), "The token must not enter the desktop bridge");

  const web = await openWeb();
  await web.client.discordChannel();
  await web.client.open();
  const requests = operator.received.filter(request => request.via === "browser");
  assert.ok(requests.length >= 4, "The browser must contact the operator directly");
  for (const {method, path, headers} of requests) {
    assert.equal(method, "GET", path);
    for (const name of ["cookie", "authorization", "referer"]) assert.ok(!(name in headers), `${path} carried ${name}`);
  }
  assert.ok((await web.session.context.cookies("https://" + operator.host)).length, "A cookie must exist for the operator");
}
