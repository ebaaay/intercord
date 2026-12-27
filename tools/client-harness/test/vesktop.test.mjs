import assert from "node:assert/strict";
import test from "node:test";
import {account} from "../lib/discord.mjs";
import {answerName, interfaces} from "../lib/fence.mjs";
import {expected, signedIn} from "../lib/front.mjs";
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
