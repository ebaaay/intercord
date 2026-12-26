// A small TURN client (RFC 8656) that asks coturn to relay to given addresses and reports each answer.
// Usage: turn-probe.mjs <server> <username> <password> <port> <peer address>...
import { createSocket } from "node:dgram";
import { createHash, createHmac, randomBytes } from "node:crypto";

const COOKIE = 0x2112a442;
const [server, username, password, portText, ...peers] = process.argv.slice(2);
const peerPort = Number(portText);
const socket = createSocket("udp4");
const waiting = new Map();
const relayed = new Set();
let realm, nonce, key;

const attribute = (type, value) => {
    const data = Buffer.from(value);
    const head = Buffer.alloc(4);
    head.writeUInt16BE(type, 0);
    head.writeUInt16BE(data.length, 2);
    return Buffer.concat([head, data, Buffer.alloc((4 - data.length % 4) % 4)]);
};
function xorAddress(address, port) {
    const value = Buffer.alloc(8);
    value[1] = 1;
    value.writeUInt16BE(port ^ COOKIE >>> 16, 2);
    value.writeUInt32BE((Buffer.from(address.split(".").map(Number)).readUInt32BE() ^ COOKIE) >>> 0, 4);
    return value;
}
function message(type, id, attributes, sign) {
    let body = Buffer.concat(attributes);
    const head = Buffer.alloc(20);
    head.writeUInt16BE(type, 0);
    head.writeUInt32BE(COOKIE, 4);
    id.copy(head, 8);
    head.writeUInt16BE(body.length + (sign ? 24 : 0), 2);
    if (sign) body = Buffer.concat([body, attribute(0x0008, createHmac("sha1", key).update(head).update(body).digest())]);
    return Buffer.concat([head, body]);
}
function read(data) {
    const attributes = new Map();
    for (let at = 20; at + 4 <= data.length;) {
        const length = data.readUInt16BE(at + 2);
        attributes.set(data.readUInt16BE(at), data.subarray(at + 4, at + 4 + length));
        at += 4 + length + (4 - length % 4) % 4;
    }
    return { type: data.readUInt16BE(0), id: data.toString("hex", 8, 20), attributes };
}
socket.on("message", data => {
    // Once a channel is bound, coturn sends what the peer says as channel data.
    if (data[0] >> 6 === 1) {
        relayed.add(data.toString("utf8", 4, 4 + data.readUInt16BE(2)));
        return;
    }
    const reply = read(data);
    if (reply.type === 0x0017) relayed.add(reply.attributes.get(0x0013)?.toString());
    waiting.get(reply.id)?.(reply);
});
// Resolves to 0 for success, a STUN error code for a refusal, or "no answer".
function request(type, attributes) {
    const id = randomBytes(12);
    const signed = key ? [attribute(0x0006, username), attribute(0x0014, realm), attribute(0x0015, nonce)] : [];
    const packet = message(type, id, [...attributes, ...signed], Boolean(key));
    return new Promise(resolve => {
        const send = () => socket.send(packet, 3478, server);
        const again = setInterval(send, 250);
        const finish = value => { clearInterval(again); clearTimeout(timer); waiting.delete(id.toString("hex")); resolve(value); };
        const timer = setTimeout(finish, 1500, { code: "no answer" });
        waiting.set(id.toString("hex"), reply => {
            const error = reply.attributes.get(0x0009);
            finish({ code: error ? error[2] * 100 + error[3] : 0, reply });
        });
        send();
    });
}

const transport = attribute(0x0019, [17, 0, 0, 0]);
const challenge = await request(0x0003, [transport]);
realm = challenge.reply?.attributes.get(0x0014);
nonce = challenge.reply?.attributes.get(0x0015);
if (challenge.code !== 401 || !realm || !nonce) throw new Error(`coturn did not ask for a password: ${challenge.code}`);
// RFC 8489 uses MD5 for this key and SHA-1 for the signature unless both sides agree on its SHA-256 forms.
// This probe offers only the first kind, and only ever talks to the test server.
key = createHash("md5").update(`${username}:${realm}:${password}`).digest();
const allocation = await request(0x0003, [transport]);
if (allocation.code !== 0) throw new Error(`coturn refused the allocation: ${allocation.code}`);

const answers = {};
for (const [index, peer] of peers.entries()) {
    const target = attribute(0x0012, xorAddress(peer, peerPort));
    const permission = (await request(0x0008, [target])).code;
    const channel = Buffer.alloc(4);
    channel.writeUInt16BE(0x4000 + index);
    // Send data even after a refusal. The listener on the other side shows whether it got through.
    for (let copy = 0; copy < 3; copy += 1) {
        socket.send(message(0x0016, randomBytes(12), [target, attribute(0x0013, `via-relay ${server} ${peer}`)]), 3478, server);
    }
    answers[peer] = { permission, channel: (await request(0x0009, [attribute(0x000c, channel), target])).code };
}
await new Promise(resolve => setTimeout(resolve, 300));
for (const peer of peers) answers[peer].echoed = relayed.has(`via-relay ${server} ${peer}`);
console.log(JSON.stringify(answers));
socket.close();
