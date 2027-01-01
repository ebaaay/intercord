// Carries UDP over a stream, so that an app in a network without any way out can reach a TURN relay. One stream for each
// address that sends, as a router keeps one port for each. Each datagram has its length in front.
import {createSocket} from "node:dgram";

const MAX = 65_507;
// A few seconds of sound. More is lost, as on a full line.
const WAITING = 256 * 1024;

export function frame(data) {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(data.length);
  return Buffer.concat([length, data]);
}

// Calls use with each whole datagram, however the stream cuts them.
export function unframe(use) {
  let rest = Buffer.alloc(0);
  return chunk => {
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 2) {
      const end = 2 + rest.readUInt16BE(0);
      if (rest.length < end) return;
      use(rest.subarray(2, end));
      rest = rest.subarray(end);
    }
  };
}

const send = (stream, data) => {
  if (data.length <= MAX && !stream.destroyed && stream.writableLength < WAITING) stream.write(frame(data));
};

// In the fence: what arrives at this socket goes out through open(), and the answers go back to whoever sent it.
export function carryOut(socket, open) {
  const streams = new Map();
  socket.on("message", (data, {address, port}) => {
    const key = address + " " + port;
    let stream = streams.get(key);
    if (!stream) {
      stream = open();
      streams.set(key, stream);
      stream.on("data", unframe(answer => socket.send(answer, port, address, () => {})));
      stream.on("error", () => {});
      stream.on("close", () => streams.delete(key));
    }
    send(stream, data);
  });
}

// On the other side: one UDP socket for each stream.
export function carryOn(stream, {host, port}) {
  const socket = createSocket("udp4");
  const waiting = [];
  let connected = false;
  socket.on("error", () => stream.destroy());
  socket.on("message", data => send(stream, data));
  socket.connect(port, host, () => {
    connected = true;
    for (const data of waiting.splice(0)) socket.send(data, () => {});
  });
  stream.on("data", unframe(data => connected ? socket.send(data, () => {}) : waiting.push(Buffer.from(data))));
  stream.on("error", () => {});
  stream.on("close", () => socket.close());
}
