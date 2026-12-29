import assert from "node:assert/strict";

export const title = "Vencord Web follows public messages, resyncs and removes a revoked channel";

export async function run({operators: [operator], openWeb}) {
  const {client, session} = await openWeb();
  const streams = () => operator.received.filter(r => r.via === "browser" && r.path.startsWith("/v1/public/live/general"));
  const history = () => operator.received.filter(r => r.via === "browser" && r.path.includes("/messages"));
  const quiet = () => Date.now() - Math.max(...history().map(({at}) => at)) > 9000;
  const unread = async () => (await client.roomState("nintendo")).unread;
  const change = async (id, method, content) => {
    const response = await operator.request("second client", "/v1/channels/general/messages/" + id, {
      method, headers: {authorization: "Bearer " + operator.token, "content-type": "application/json"},
      body: content === undefined ? undefined : JSON.stringify({content})
    });
    assert.equal(response.status, 200);
  };
  await client.discordChannel();
  await client.open();
  await client.openRoom("general");
  await client.eventually(() => streams().some(r => r.status === 200), true, "The read-only client must stream from the operator");
  assert.ok((await session.context.cookies("https://" + operator.host)).length, "The operator must have a browser cookie");
  for (const {method, headers} of streams()) {
    assert.equal(method, "GET");
    for (const name of ["cookie", "authorization", "referer"]) assert.ok(!(name in headers), name);
  }
  await client.eventually(quiet, true, "Healthy live delivery must stop history polls");

  if (await unread()) {
    await client.room("nintendo").click({button: "right"});
    await client.choose("Mark As Read");
  }
  await client.eventually(unread, false, "The inactive channel must be read before the post");
  await operator.post("nintendo", "Unread in another public channel");
  await client.eventually(unread, true,
    "Another public channel must become unread on a catalog heartbeat", 12_000);

  const {id} = await operator.post("general", "Public stream create");
  await client.row("Public stream create").waitFor({timeout: 3000});
  await change(id, "PATCH", "Public stream edit");
  await client.row("Public stream edit").waitFor({timeout: 3000});
  await change(id, "DELETE");
  await client.row("Public stream edit").waitFor({state: "detached", timeout: 3000});

  const {id: missed} = await operator.post("general", "Will disappear during the outage");
  await client.row("Will disappear during the outage").waitFor({timeout: 3000});
  const pattern = "**/v1/public/live/**";
  const block = route => route.abort();
  await session.context.route(pattern, block);
  await operator.restart({});
  const connected = streams().length;
  await change(missed, "DELETE");
  await operator.post("general", "Posted during the outage");
  await client.row("Posted during the outage").waitFor({timeout: 12_000});
  await client.row("Will disappear during the outage").waitFor({state: "detached"});
  assert.equal(streams().length, connected, "The fallback must work while live requests are blocked");
  await session.context.unroute(pattern, block);
  await client.eventually(() => streams().slice(connected).some(r => r.status === 200), true, "The stream must reconnect", 35_000);
  await client.eventually(quiet, true, "Polling must stop after reconnect and resync");

  await operator.restart({general: [{type: "role", id: "everyone", allow: "0", deny: "1024"}]});
  await client.room("general").waitFor({state: "detached"});
  await client.row("Posted during the outage").waitFor({state: "detached"});
}
