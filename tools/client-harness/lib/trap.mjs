// Chromium resolves every name and address to this listener. Requests that Playwright can answer never
// get here, so a visitor is something the page tried to reach by another way.
import {createSocket} from "node:dgram";
import {once} from "node:events";
import {createServer} from "node:net";

export function describe(data) {
  // The Host header of a plain request, or the server name in a TLS greeting.
  const text = data.toString("latin1");
  const names = text.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g) ?? [];
  return text.match(/^Host: (\S+)/mi)?.[1] ?? names.sort((a, b) => b.length - a.length)[0] ?? "an unnamed host";
}

export async function openTrap(report) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const sockets = new Set();
    const tcp = createServer(socket => {
      sockets.add(socket);
      let named = false;
      socket.on("error", () => {});
      socket.once("data", data => {
        named = true;
        report("Direct connection to " + describe(data));
        socket.destroy();
      });
      socket.once("close", () => {
        sockets.delete(socket);
        if (!named) report("Direct connection without data");
      });
    }).listen(0, "127.0.0.1");
    await once(tcp, "listening");
    const {port} = tcp.address();
    // WebTransport and other UDP use the same port number.
    const udp = createSocket("udp4");
    udp.on("message", () => report("Direct UDP packet"));
    const bound = await new Promise(resolve => {
      udp.once("error", () => resolve(false));
      udp.bind(port, "127.0.0.1", () => resolve(true));
    });
    const close = async () => {
      for (const socket of sockets) socket.destroy();
      tcp.close();
      if (bound) udp.close();
    };
    if (bound) return {port, close};
    await close();
  }
  throw new Error("No port is free for both TCP and UDP");
}
