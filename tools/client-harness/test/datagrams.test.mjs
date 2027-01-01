import assert from "node:assert/strict";
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {connect, createServer} from "node:net";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {carryOn, carryOut, frame, unframe} from "../lib/datagrams.mjs";

test("datagrams stay whole, however the stream cuts them", () => {
  const all = [Buffer.from("one"), Buffer.alloc(0), Buffer.alloc(300, 7)];
  const bytes = Buffer.concat(all.map(frame));
  for (const size of [1, 2, 5, bytes.length]) {
    const got = [];
    const read = unframe(data => got.push(Buffer.from(data)));
    for (let at = 0; at < bytes.length; at += size) read(bytes.subarray(at, at + size));
    assert.deepEqual(got, all);
  }
});

test("each sender gets its own answers through the line", {skip: process.platform === "win32"}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ic-datagrams-"));
  const [far, near, one, two] = Array.from({length: 4}, () => createSocket("udp4"));
  for (const socket of [far, near, one, two]) await once(socket.bind(0, "127.0.0.1"), "listening");
  const from = new Set();
  far.on("message", (data, {address, port}) => {
    from.add(port);
    far.send("answer to " + data, port, address);
  });
  const path = join(directory, "line"), streams = [];
  const server = createServer(stream => carryOn(stream, {host: "127.0.0.1", port: far.address().port}));
  await once(server.listen(path), "listening");
  carryOut(near, () => {
    streams.push(connect(path));
    return streams.at(-1);
  });
  for (const text of ["first", "second"]) {
    const answers = [one, two].map(socket => once(socket, "message"));
    for (const [index, socket] of [one, two].entries()) socket.send(`${text} ${index}`, near.address().port, "127.0.0.1");
    assert.deepEqual((await Promise.all(answers)).map(([data]) => data.toString()), [`answer to ${text} 0`, `answer to ${text} 1`]);
  }
  assert.equal(from.size, 2);
  assert.equal(streams.length, 2);
  for (const stream of streams) stream.destroy();
  for (const socket of [far, near, one, two]) socket.close();
  server.close();
  await rm(directory, {recursive: true});
});
