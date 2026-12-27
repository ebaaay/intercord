// Chromium resolves every name and address to this listener. Requests that Playwright can answer never
// get here, so a visitor is something the page tried to reach by another way.
import {createSocket} from "node:dgram";
import {createServer} from "node:net";

export function describe(data) {
  // The Host header of a plain request, or the server name in a TLS greeting.
  const text = data.toString("latin1");
  const names = text.match(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g) ?? [];
  return text.match(/^Host: (\S+)/mi)?.[1] ?? names.sort((a, b) => b.length - a.length)[0] ?? "an unnamed host";
}

function bind(socket, start) {
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    start(() => {
      socket.off("error", reject);
      resolve();
    });
  });
}

// Windows reserves ranges of ports, for one protocol and not the other. The system tends to offer
// neighbours, which can all lie in one range, so random ports follow.
function* candidates() {
  for (let attempt = 0; attempt < 10; attempt++) yield 0;
  for (let attempt = 0; attempt < 90; attempt++) yield 20_000 + Math.floor(Math.random() * 40_000);
}

// TCP and UDP must share the port, because Chromium's rule names one for both. UDP is the one that
// Windows refuses more often, so it goes first.
export async function openTrap(report, ports = candidates()) {
  let failure;
  for (const wanted of ports) {
    const sockets = new Set();
    const udp = createSocket("udp4");
    udp.on("message", () => report("Direct UDP packet"));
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
    });
    const close = async () => {
      for (const socket of sockets) socket.destroy();
      if (tcp.listening) tcp.close();
      try {
        udp.close();
      } catch {
        // It never opened.
      }
    };
    try {
      await bind(udp, ready => udp.bind(wanted, "127.0.0.1", ready));
      const {port} = udp.address();
      await bind(tcp, ready => tcp.listen(port, "127.0.0.1", ready));
      return {port, close};
    } catch (error) {
      failure = error;
      await close();
    }
  }
  throw new Error("The network trap found no port that is free for both TCP and UDP. Last error: " + failure?.message, {cause: failure});
}
