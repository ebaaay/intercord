import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import {request} from "node:https";
import {mkdtemp, rm} from "node:fs/promises";
import {connect} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {connect as connectTls} from "node:tls";
import WebSocket, {WebSocketServer} from "ws";
import {account} from "../lib/discord.mjs";
import {answerName, interfaces} from "../lib/fence.mjs";
import {expected, openFront, signedIn} from "../lib/front.mjs";
import {findLeaks} from "../lib/leaks.mjs";
import {openLine} from "../lib/operator.mjs";
import {trapIdentity} from "../lib/trap.mjs";
import {required} from "../scenarios/index.mjs";
import {leftOut, shared} from "../vesktop/index.mjs";

test("the fence sees every network interface", () => {
  const header = "Inter-|   Receive  |  Transmit\n face |bytes packets|bytes packets\n";
  assert.deepEqual(interfaces(header + "    lo:       0       0    0\n"), ["lo"]);
  assert.deepEqual(interfaces(header + "    lo:       0 0\n  eth0: 12 3\nwlan0:4 5\n"), ["lo", "eth0", "wlan0"]);
});

test("every name leads to loopback, and only an IPv4 question gets an address", () => {
  const query = type => Buffer.concat([
    Buffer.from([0xab, 0xcd, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1]), Buffer.from("\x05Guard\x07example\x00", "latin1"), Buffer.from([0, type, 0, 1]),
    // An option after the question, which the answer must not repeat.
    Buffer.from([0, 0, 41, 4, 208, 0, 0, 0, 0, 0, 0])
  ]);
  const {name, reply} = answerName(query(1));
  assert.equal(name, "guard.example");
  assert.deepEqual([...reply.subarray(0, 12)], [0xab, 0xcd, 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual([...reply.subarray(-4)], [127, 0, 0, 1]);
  assert.equal(reply.length, 12 + 19 + 16);
  const other = answerName(query(28)).reply;
  assert.equal(other.readUInt16BE(6), 0);
  assert.equal(other.length, 12 + 19);
});

test("only Discord, the operators and Vesktop's own start-up may be looked up", () => {
  const operators = [{host: "intercord.test"}];
  for (const name of ["discord.com", "gateway.discord.gg", "cdn.discordapp.com", "intercord.test", "github.com"]) assert.ok(expected(name, operators), name);
  for (const name of ["second.test", "example.com", "discord.com.example", "evil-discord.com", "api.github.com"]) assert.ok(!expected(name, operators), name);
});

test("the invented account is signed in before Discord's own code runs", () => {
  const page = signedIn(Buffer.from("<!DOCTYPE html><html><head><script src=\"/assets/web.js\"></script></head></html>"));
  assert.ok(page.indexOf(account.token) < page.indexOf("/assets/web.js"));
  assert.throws(() => signedIn(Buffer.from("<html></html>")), /another structure/);
});

test("Vesktop runs every web scenario that is not left out by name", () => {
  for (const [name, reason] of Object.entries(leftOut)) assert.ok(required.includes(name) && reason, name);
  assert.deepEqual([...shared, ...Object.keys(leftOut)].sort(), [...required].sort());
});

// The real front and records with a gateway that accepts everything. use gets a client's three ways to send.
async function throughFront(use) {
  const gateway = createServer((incoming, outgoing) => incoming.resume().on("end", () => outgoing.end("{}")));
  const live = new WebSocketServer({server: gateway});
  await once(gateway.listen(0, "127.0.0.1"), "listening");
  const directory = await mkdtemp(join(tmpdir(), "intercord-front-"));
  const path = process.platform === "win32" ? "\\\\.\\pipe\\" + directory.replace(/\W/g, "-") : join(directory, "front");
  const operator = {host: "intercord.test", ...openLine(gateway.address().port)};
  const session = {answered: [], frames: [], held: [], loading: new Set()}, violations = [];
  const front = await openFront({
    path, tls: await trapIdentity(), assets: {get: async () => ({status: 200, body: Buffer.from("file")})}, operators: [operator],
    faults: {dropAcknowledgements: 0}, via: "desktop", session, violation: text => violations.push(text), activity() {}
  });
  const secure = servername => () => connectTls({socket: connect(path), servername, rejectUnauthorized: false});
  try {
    await use({
      async send(host, url, headers, method = "GET") {
        const sent = request({host, path: url, method, headers, defaultPort: 443, createConnection: secure(host)}).end();
        const [answer] = await once(sent, "response");
        await once(answer.resume(), "end");
      },
      async open(headers) {
        const socket = new WebSocket("wss://intercord.test/v1/channels/sega/live", {headers, createConnection: secure("intercord.test")});
        await once(socket, "open");
        return socket;
      },
      async write(text) {
        const socket = secure("intercord.test")();
        socket.on("error", () => {});
        socket.write(text);
        await once(socket.resume(), "close");
      }
    });
    // A closing socket reaches the front a little later than the client's own event.
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally {
    await front.close();
    for (const client of live.clients) client.terminate();
    gateway.closeAllConnections();
    gateway.close();
    await rm(directory, {recursive: true, force: true});
  }
  const data = [["message", "Private to the operator"]];
  return {leaks: findLeaks({operators: [operator], data, sessions: [session], assets: {requests: []}}).join("\n"), violations};
}

const token = account.token;
const rest = "/v1/channels/sega/messages";
for (const [name, use] of Object.entries({
  "a header that is not passed on": ({send}) => send("intercord.test", rest, {"keep-alive": token}),
  "a second Authorization header": ({send}) => send("intercord.test", rest, {authorization: ["Bearer guest", token]}),
  "hex text in a header": ({send}) => send("intercord.test", rest, {accept: "a;x=" + Buffer.from(token).toString("hex")}),
  "a second Host of the live connection": async ({open}) => (await open({host: ["intercord.test", token]})).terminate(),
  "a ping": async ({open}) => {
    const socket = await open();
    socket.ping(token);
    await once(socket, "pong");
    socket.terminate();
  },
  "a pong": async ({open}) => {
    const socket = await open();
    socket.pong(token);
    socket.ping();
    await once(socket, "pong");
    socket.terminate();
  },
  "a close reason": async ({open}) => {
    const socket = await open();
    socket.close(1000, token);
    await once(socket, "close");
  }
})) test("Discord's token is found at an operator in " + name, async () => {
  const {leaks, violations} = await throughFront(use);
  assert.match(leaks, /Discord data at intercord\.test: Discord token/);
  assert.deepEqual(violations, []);
});

test("operator data is found in the header of a file or of a question before a request", async () => {
  const secret = {"x-a": "Private to the operator"};
  for (const use of [
    ({send}) => send("discord.com", "/assets/a.js", secret),
    ({send}) => send("discord.com", "/api/v9/x", {...secret, "access-control-request-method": "GET"}, "OPTIONS")
  ]) assert.match((await throughFront(use)).leaks, /Operator data in a Discord request: message/);
  assert.equal((await throughFront(({send}) => send("discord.com", "/assets/a.js", {"x-a": "1"}))).leaks, "");
});

test("what is not HTTP is a violation", async () => {
  assert.match((await throughFront(({write}) => write(token + "\r\n\r\n"))).violations.join(), /Unreadable request/);
  assert.match((await throughFront(({write}) => write("CONNECT " + token + ":443 HTTP/1.1\r\nHost: a\r\n\r\n"))).violations.join(), /CONNECT/);
});
