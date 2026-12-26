// A TURN client that is just large enough to ask coturn for things it must refuse.
// Browsers and coturn's own test client hide the error codes that these checks need.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import net from "node:net";
import tls from "node:tls";

const COOKIE = 0x2112a442;
const BINDING = 0x0001;
const REQUEST = { allocate: 0x0003, refresh: 0x0004, createPermission: 0x0008, channelBind: 0x0009 };
const SEND = 0x0016, DATA = 0x0017;
const ATTR = {
    username: 0x0006, integrity: 0x0008, error: 0x0009, channel: 0x000c, lifetime: 0x000d, peer: 0x0012,
    data: 0x0013, realm: 0x0014, nonce: 0x0015, relayed: 0x0016, family: 0x0017, transport: 0x0019
};

function attribute(type, value) {
    const out = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
    out.writeUInt16BE(type, 0);
    out.writeUInt16BE(value.length, 2);
    value.copy(out, 4);
    return out;
}

function u32(value) {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value);
    return out;
}

function addressBytes(address) {
    if (net.isIPv4(address)) return Buffer.from(address.split(".").map(Number));
    const mapped = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
    if (mapped) {
        const [a, b, c, d] = mapped[2].split(".").map(Number);
        address = `${mapped[1]}${(a << 8 | b).toString(16)}:${(c << 8 | d).toString(16)}`;
    }
    const [head, tail] = address.split("::").map(half => half ? half.split(":") : []);
    const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
    return Buffer.from(groups.map(group => group.padStart(4, "0")).join(""), "hex");
}

// XOR-PEER-ADDRESS and XOR-RELAYED-ADDRESS.
function peerValue(address, port, id) {
    const bytes = addressBytes(address), mask = Buffer.concat([u32(COOKIE), id]);
    const out = Buffer.alloc(4);
    out[1] = bytes.length === 4 ? 1 : 2;
    out.writeUInt16BE(port ^ COOKIE >>> 16, 2);
    return Buffer.concat([out, bytes.map((byte, i) => byte ^ mask[i])]);
}

function message(type, id, attributes, key) {
    let body = Buffer.concat(attributes);
    const header = length => {
        const out = Buffer.alloc(8);
        out.writeUInt16BE(type, 0);
        out.writeUInt16BE(length, 2);
        out.writeUInt32BE(COOKIE, 4);
        return Buffer.concat([out, id]);
    };
    if (key) {
        const signed = Buffer.concat([header(body.length + 24), body]);
        body = Buffer.concat([body, attribute(ATTR.integrity, createHmac("sha1", key).update(signed).digest())]);
    }
    return Buffer.concat([header(body.length), body]);
}

function parse(data) {
    const attributes = new Map();
    for (let at = 20; at + 4 <= data.length;) {
        const type = data.readUInt16BE(at), length = data.readUInt16BE(at + 2);
        if (!attributes.has(type)) attributes.set(type, data.subarray(at + 4, at + 4 + length));
        at += 4 + Math.ceil(length / 4) * 4;
    }
    return { type: data.readUInt16BE(0), id: data.toString("hex", 8, 20), attributes };
}

/** Sends requests without a credential and counts the replies. */
export async function countReplies(url, kind, requests, wait = 1000) {
    const socket = createSocket("udp4");
    let replies = 0;
    socket.on("message", () => replies++);
    if (url.localAddress) await new Promise(resolve => socket.bind(0, url.localAddress, resolve));
    await new Promise(resolve => socket.connect(url.port, url.host, resolve));
    for (let i = 0; i < requests; i++) socket.send(kind === "binding"
        ? message(BINDING, randomBytes(12), [])
        : message(REQUEST.allocate, randomBytes(12), [attribute(ATTR.transport, Buffer.from([17, 0, 0, 0]))]));
    await new Promise(resolve => setTimeout(resolve, wait));
    socket.close();
    return replies;
}

async function connect(url, ca, receive) {
    const { host, port, transport, localAddress } = url;
    if (transport === "udp") {
        const socket = createSocket(net.isIPv6(host) ? "udp6" : "udp4");
        socket.on("message", receive);
        socket.on("error", () => {});
        if (localAddress) await new Promise(resolve => socket.bind(0, localAddress, resolve));
        await new Promise(resolve => socket.connect(port, host, resolve));
        return { send: data => socket.send(data), close: () => socket.close() };
    }
    const raw = net.connect({ host, port, localAddress });
    raw.on("error", () => {});
    const socket = transport === "tls" ? tls.connect({ socket: raw, ca, servername: url.name }) : raw;
    let buffered = Buffer.alloc(0);
    socket.on("data", data => {
        buffered = Buffer.concat([buffered, data]);
        while (buffered.length >= 20) {
            const size = 20 + buffered.readUInt16BE(2);
            if (buffered.length < size) break;
            receive(buffered.subarray(0, size));
            buffered = buffered.subarray(size);
        }
    });
    await new Promise((resolve, reject) =>
        socket.once(transport === "tls" ? "secureConnect" : "connect", resolve).once("error", reject));
    socket.on("error", () => {});
    return { send: data => socket.write(data), close: () => socket.destroy(), reset: () => raw.resetAndDestroy() };
}

export class TurnClient {
    #pending = new Map();
    #received = [];
    #waiting = [];
    #auth = [];
    #key;
    #link;

    /** `url` is `{ host, port, transport: "udp" | "tcp" | "tls", name?, localAddress? }`. */
    static async open(url, ca) {
        const client = new TurnClient();
        client.#link = await connect(url, ca, data => client.#receive(data));
        return client;
    }

    close() { this.#link.close(); }

    /** Breaks a TCP or TLS connection, as a lost network does. */
    reset() { this.#link.reset(); }

    /** Sends the start of a frame that is larger than any frame may be. */
    sendNonsense() {
        const frame = Buffer.alloc(64);
        frame.writeUInt16BE(0x4001, 0);
        frame.writeUInt16BE(0xfff0, 2);
        this.#link.send(frame);
    }

    #receive(data) {
        const reply = parse(data);
        if (reply.type === DATA) {
            const text = reply.attributes.get(ATTR.data).toString();
            const waiter = this.#waiting.shift();
            if (waiter) waiter(text);
            else this.#received.push(text);
        } else this.#pending.get(reply.id)?.(reply);
    }

    /** Resolves to `{ code: 0, attributes }` or to the error code of the reply. */
    async #request(type, build = () => []) {
        const id = randomBytes(12);
        const packet = message(type, id, [...build(id), ...this.#auth], this.#key);
        const reply = await new Promise((resolve, reject) => {
            // Coturn limits its 401 replies for each address, so a lost one is normal.
            const retry = setInterval(() => this.#link.send(packet), 500);
            const timer = setTimeout(() => finish(reject, new Error("no reply from the TURN server")), 5000);
            const finish = (settle, value) => {
                clearInterval(retry);
                clearTimeout(timer);
                this.#pending.delete(id.toString("hex"));
                settle(value);
            };
            this.#pending.set(id.toString("hex"), value => finish(resolve, value));
            this.#link.send(packet);
        });
        const error = reply.attributes.get(ATTR.error);
        return { code: error ? error[2] * 100 + error[3] : 0, attributes: reply.attributes };
    }

    /** Runs the 401 challenge, then asks for a relay. Without a credential it stops at the challenge. */
    async allocate(credential, { protocol = 17, family } = {}) {
        const build = () => [
            attribute(ATTR.transport, Buffer.from([protocol, 0, 0, 0])),
            ...family ? [attribute(ATTR.family, Buffer.from([family, 0, 0, 0]))] : []
        ];
        const challenge = await this.#request(REQUEST.allocate, build);
        if (!credential || challenge.code !== 401) return challenge;
        const realm = challenge.attributes.get(ATTR.realm), nonce = challenge.attributes.get(ATTR.nonce);
        this.#auth = [
            attribute(ATTR.username, Buffer.from(credential.username)),
            attribute(ATTR.realm, realm),
            attribute(ATTR.nonce, nonce)
        ];
        // MD5 is not a choice: RFC 8489 section 9.2.2 defines this key with it, and
        // coturn's shared-secret mode offers nothing else. Test client only.
        this.#key = createHash("md5").update(`${credential.username}:${realm}:${credential.credential}`).digest();
        const result = await this.#request(REQUEST.allocate, build);
        const relayed = result.attributes.get(ATTR.relayed);
        if (relayed) {
            const mask = u32(COOKIE);
            result.relay = {
                address: [...relayed.subarray(4, 8)].map((byte, i) => byte ^ mask[i]).join("."),
                port: relayed.readUInt16BE(2) ^ COOKIE >>> 16
            };
            result.lifetime = result.attributes.get(ATTR.lifetime).readUInt32BE();
        }
        return result;
    }

    /** A lifetime of 0 closes the relay. */
    async refresh(lifetime = 600) {
        return (await this.#request(REQUEST.refresh, () => [attribute(ATTR.lifetime, u32(lifetime))])).code;
    }

    async permit(address) {
        return (await this.#request(REQUEST.createPermission, id =>
            [attribute(ATTR.peer, peerValue(address, 0, id))])).code;
    }

    async bind(address, port, channel = 0x4000) {
        return (await this.#request(REQUEST.channelBind, id => [
            attribute(ATTR.channel, Buffer.from([channel >> 8, channel & 0xff, 0, 0])),
            attribute(ATTR.peer, peerValue(address, port, id))
        ])).code;
    }

    /** A Send indication has no reply. The server must drop it unless a permission exists. */
    send(address, port, text) {
        const id = randomBytes(12);
        this.#link.send(message(SEND, id, [
            attribute(ATTR.peer, peerValue(address, port, id)), attribute(ATTR.data, Buffer.from(text))
        ]));
    }

    receive(wait = 2000) {
        if (this.#received.length) return Promise.resolve(this.#received.shift());
        return new Promise(resolve => {
            const waiter = text => { clearTimeout(timer); resolve(text); };
            const timer = setTimeout(() => {
                this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
                resolve(null);
            }, wait);
            this.#waiting.push(waiter);
        });
    }
}
