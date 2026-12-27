// Chromium resolves every name and address to this listener. Requests that Playwright can answer never
// get here, so a visitor is something the page tried to reach by another way.
import {createHash, X509Certificate} from "node:crypto";
import {createSocket} from "node:dgram";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TLSSocket} from "node:tls";
import {run} from "./exec.mjs";

export function describe(data) {
  // The server name in a TLS greeting that never became a request.
  const names = data.toString("latin1").match(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g) ?? [];
  return names.sort((a, b) => b.length - a.length)[0] ?? "an unnamed host";
}

export function readRequest(text, scheme) {
  const [, method, path] = text.match(/^([A-Z]+) (\S+) HTTP\/1\.1\r\n/) ?? [];
  const host = text.match(/^Host: (\S+)/mi)?.[1];
  return method && host ? `${method} ${scheme}://${host}${path}` : undefined;
}

// A certificate for this run only. Chromium accepts it by its key, so that the trap can read which
// request came and not only for which host. No other browser or program trusts it.
let identity;
export function trapIdentity() {
  return identity ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), "intercord-trap-"));
    try {
      const keyFile = join(directory, "key.txt"), certificateFile = join(directory, "certificate.txt");
      await run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
        "-subj", "/CN=trap.test", "-keyout", keyFile, "-out", certificateFile], {stdio: "ignore"});
      const [key, cert] = await Promise.all([readFile(keyFile), readFile(certificateFile)]);
      const publicKey = new X509Certificate(cert).publicKey.export({type: "spki", format: "der"});
      return {key, cert, fingerprint: createHash("sha256").update(publicKey).digest("base64")};
    } finally {
      await rm(directory, {recursive: true, force: true, maxRetries: 5});
    }
  })();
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
  const {key, cert, fingerprint} = await trapIdentity();
  let failure;
  for (const wanted of ports) {
    const sockets = new Set();
    const udp = createSocket("udp4");
    udp.on("message", () => report("Direct UDP packet"));
    // Every visitor is reported once: with its request if one arrives, or else with what is known.
    function answer(stream, scheme, done) {
      let text = "";
      stream.on("error", () => {});
      stream.on("data", chunk => {
        text += chunk.toString("latin1");
        if (!text.includes("\r\n\r\n") && text.length < 16_384) return;
        const request = readRequest(text, scheme);
        if (request) done("Direct request " + request);
        stream.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      });
    }
    const tcp = createServer(socket => {
      sockets.add(socket);
      let known = "Direct connection without data", reported = false;
      const done = text => {
        if (!reported) report(text);
        reported = true;
      };
      socket.on("error", () => {});
      socket.once("close", () => {
        sockets.delete(socket);
        done(known);
      });
      socket.once("data", data => {
        // 22 starts a TLS greeting.
        if (data[0] !== 22) {
          known = "Direct connection with unreadable data";
          answer(socket, "http", done);
          socket.emit("data", data);
          return;
        }
        known = "Direct connection to " + describe(data);
        socket.pause();
        socket.unshift(data);
        answer(new TLSSocket(socket, {isServer: true, key, cert, ALPNProtocols: ["http/1.1"]}), "https", done);
      });
    });
    // Lets a visitor that is still greeting say what it wants.
    const settled = async () => {
      for (let wait = 0; wait < 40 && sockets.size; wait++) await new Promise(resolve => setTimeout(resolve, 50));
    };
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
      return {port, fingerprint, settled, close};
    } catch (error) {
      failure = error;
      await close();
    }
  }
  throw new Error("The network trap found no port that is free for both TCP and UDP. Last error: " + failure?.message, {cause: failure});
}
