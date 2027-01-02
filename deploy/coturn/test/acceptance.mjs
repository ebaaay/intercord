// Runs inside the client network of run.sh, against the shipped configuration.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import net from "node:net";
import { TurnClient, countReplies } from "./turn-client.mjs";

const dir = process.argv[2];
const HOST = "10.99.1.1", CLIENT = "10.99.1.2", OTHER = "10.99.2.2", PUBLIC = "203.0.113.10";
const RELAY = "10.213.77.1", SFU = "10.213.77.2", PORT = 9000;
const UDP = { host: HOST, port: 3478, transport: "udp" };
const TCP = { host: HOST, port: 3478, transport: "tcp" };
const IPV6 = { host: "2001:db8:1::1", port: 3478, transport: "udp" };
const TLS = { host: HOST, port: 5349, transport: "tls", name: "turn.intercord.test" };

const credentials = JSON.parse(readFileSync(`${dir}/credentials.json`));
const ca = readFileSync(`${dir}/cert.pem`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = name => readFileSync(`${dir}/${name}.log`, "utf8").trim().split("\n").map(JSON.parse);
const everywhere = () => ["sfu", "other", "public", "host", "client"].flatMap(log);

const open = [];
async function client(url = UDP) {
    const turn = await TurnClient.open(url, ca);
    open.push(turn);
    return turn;
}
after(() => open.forEach(turn => turn.close()));

// Accepted now, and refused once its time is over in the last test.
const early = await client();
const earlyResult = await early.allocate(credentials.short);

async function direct(address, text) {
    const socket = createSocket(address.includes(":") ? "udp6" : "udp4");
    const answer = await new Promise(resolve => {
        socket.on("message", data => resolve(`${data}`));
        socket.on("error", () => resolve(null));
        socket.send(text, PORT, address, () => {});
        setTimeout(resolve, 700, null);
    });
    socket.close();
    return answer;
}

for (const [name, url] of Object.entries({ UDP, TCP, TLS, IPV6 }))
    test(`a gateway credential opens a relay to the SFU over ${name}`, async () => {
        const turn = await client(url);
        const result = await turn.allocate(credentials.valid);
        assert.equal(result.code, 0);
        assert.equal(result.relay.address, RELAY);
        assert.ok(result.relay.port >= 50000 && result.relay.port <= 50999);
        assert.equal(result.lifetime, 600);
        assert.equal(await turn.permit(SFU), 0);
        turn.send(SFU, PORT, `hello over ${name}`);
        assert.equal(await turn.receive(), `echo hello over ${name}`);
        const seen = log("sfu").find(entry => entry.text === `hello over ${name}`);
        assert.deepEqual([seen.from, seen.port], [RELAY, result.relay.port]);
    });

test("a channel to the SFU can be bound", async () => {
    const turn = await client();
    assert.equal((await turn.allocate(credentials.valid)).code, 0);
    assert.equal(await turn.bind(SFU, PORT), 0);
});

const { valid } = credentials;
const [expiry, id] = valid.username.split(":");
const refused = {
    "no credential": undefined,
    "an expired credential": credentials.expired,
    "a credential made with another secret": credentials.wrong_secret,
    "an expired credential with a later time": {
        username: `${expiry}:${credentials.expired.username.split(":")[1]}`, credential: credentials.expired.credential
    },
    "a longer lifetime": { ...valid, username: `${Number(expiry) + 1}:${id}` },
    "a changed name": { ...valid, username: `${expiry}:A${id}` },
    "a name without a time": { ...valid, username: id },
    "a changed password": { ...valid, credential: Buffer.alloc(20, 1).toString("base64") },
    "an empty password": { ...valid, credential: "" }
};
for (const [name, credential] of Object.entries(refused))
    test(`${name} is refused`, async () => {
        const result = await (await client()).allocate(credential);
        assert.equal(result.code, 401);
        assert.equal(result.relay, undefined);
    });

test("every address that must be refused answers without the relay", async () => {
    // Otherwise a refusal below could be mistaken for a dead address.
    for (const address of [OTHER, PUBLIC, HOST]) assert.equal(await direct(address, "control"), "echo control", address);
    // run.sh asked the loopback listeners from the host itself.
    for (const address of ["127.0.0.1", "::1"])
        assert.ok(log("host").some(entry => entry.at === address && entry.text === "control"), address);
});

test("the relay refuses every peer except the SFU", async () => {
    const turn = await client();
    assert.equal((await turn.allocate(credentials.valid)).code, 0);
    const peers = {
        "another client": OTHER, "the client itself": CLIENT, "a public address": PUBLIC, loopback: "127.0.0.1",
        "loopback, second form": "127.0.0.2", "the host's public address": HOST, "the relay's own address": RELAY,
        "the link's network address": "10.213.77.0", "the link's broadcast address": "10.213.77.3",
        "a neighbour of the SFU": "10.213.77.4", "cloud metadata": "169.254.169.254", "any address": "0.0.0.0",
        multicast: "224.0.0.1", broadcast: "255.255.255.255"
    };
    let channel = 0x4001;
    for (const [name, address] of Object.entries(peers)) {
        assert.equal(await turn.permit(address), 403, `permission for ${name}`);
        assert.equal(await turn.bind(address, PORT, channel++), 403, `channel to ${name}`);
        turn.send(address, PORT, "smuggled");
    }
    // An IPv4 relay may also answer 443, peer address family mismatch.
    for (const address of ["::1", "2001:db8::10", "fe80::1", `::ffff:${OTHER}`, "::ffff:127.0.0.1", `::ffff:${SFU}`]) {
        assert.ok([403, 443].includes(await turn.permit(address)), `permission for ${address}`);
        assert.ok([403, 443].includes(await turn.bind(address, PORT, channel++)), `channel to ${address}`);
        turn.send(address, PORT, "smuggled");
    }
    // The same relay still works, so the refusals were not a dead session.
    assert.equal(await turn.permit(SFU), 0);
    turn.send(SFU, PORT, "still open");
    assert.equal(await turn.receive(), "echo still open");
    assert.deepEqual(everywhere().filter(entry => entry.text === "smuggled"), []);
});

test("there is no TCP relay and no IPv6 relay", async () => {
    assert.equal((await (await client(TCP)).allocate(credentials.valid, { protocol: 6 })).code, 442);
    assert.equal((await (await client()).allocate(credentials.valid, { family: 2 })).code, 440);
});

// run.sh gives the client 10.99.1.100 to 10.99.1.199 as well. Coturn slows down
// one address that signs in too often, which is tested on its own below.
const from = i => ({ ...UDP, localAddress: `10.99.1.${100 + i % 100}` });

test("one member opens at most 24 relays, also with a renewed credential", async () => {
    const [before, renewed] = credentials.quota;
    assert.notEqual(before.username, renewed.username);
    const codes = await Promise.all(Array.from({ length: 24 }, async (_, i) =>
        (await (await client(from(i))).allocate(i % 2 ? before : renewed)).code));
    assert.deepEqual(codes, Array(24).fill(0));
    for (const credential of [before, renewed])
        assert.equal((await (await client(from(30))).allocate(credential)).code, 486);
    assert.equal((await (await client()).allocate(credentials.valid)).code, 0);
});

test("all members together open at most 800 relays", async () => {
    const { crowd } = credentials, opened = [], codes = new Map();
    for (let round = 0; round < 24; round++) {
        await Promise.all(crowd.map(async (credential, i) => {
            const turn = await client(from(round * crowd.length + i));
            const { code } = await turn.allocate(credential);
            codes.set(code, (codes.get(code) ?? 0) + 1);
            if (code === 0) opened.push(turn);
        }));
        if (codes.has(486)) break;
    }
    // The tests above still hold about forty relays.
    assert.deepEqual([...codes.keys()].sort(), [0, 486]);
    assert.ok(opened.length > 700 && opened.length < 800, `${opened.length} relays`);
    assert.equal((await (await client()).allocate(credentials.valid)).code, 486);
    const released = await Promise.all(opened.map(turn => turn.refresh(0)));
    assert.ok(released.every(code => code === 0));
    // Coturn frees them within about a second.
    let code = 486;
    for (let i = 0; i < 20 && code === 486; i++) {
        await sleep(250);
        code = (await (await client(from(i))).allocate(credentials.valid)).code;
    }
    assert.equal(code, 0);
});

test("a full room at 96 kbit/s fits while one member floods 24 relays", async () => {
    // The most that the SFU lets 16 speakers send, with 52 bytes of headers.
    const limit = Number(/^max-bps=(\d+)$/m.exec(readFileSync(`${dir}/bin/turnserver.conf`, "utf8"))[1]);
    assert.ok(limit >= 16 * (12000 + 100 * 52));

    const listener = await client();
    assert.equal((await listener.allocate(credentials.valid)).code, 0);
    assert.equal(await listener.permit(SFU), 0);
    const flood = spawn(process.execPath, [`${import.meta.dirname}/flood.mjs`, dir, "10.99.1.150"], { stdio: ["ignore", "pipe", "inherit"] });
    try {
        assert.equal(`${(await once(flood.stdout, "data"))[0]}`, "flooding\n");
        listener.send(SFU, PORT, "room");
        let heard = 0;
        while (await listener.receive(1000) !== null) heard++;
        assert.equal(flood.exitCode, null);
        assert.equal(heard, 16 * 50 * 3);
    } finally {
        flood.kill();
    }
});

test("a relay carries at most about 2.9 Mbit/s", async () => {
    const turn = await client();
    assert.equal((await turn.allocate(credentials.valid)).code, 0);
    assert.equal(await turn.permit(SFU), 0);
    // 1.2 MB within half a second.
    for (let i = 0; i < 12; i++) {
        for (let k = 0; k < 100; k++) turn.send(SFU, PORT, `bulk${"-".repeat(996)}`);
        await sleep(40);
    }
    await sleep(300);
    const arrived = log("sfu").filter(entry => entry.text?.startsWith("bulk")).length;
    // 360 KB for each of the one or two seconds that this touches.
    assert.ok(arrived >= 100 && arrived <= 750, `${arrived} of 1200 packets arrived`);
});

test("strangers get few replies and no STUN service", async () => {
    // Each 401 could go to somebody whose address was forged.
    const replies = await countReplies({ ...UDP, localAddress: "10.99.1.210" }, "allocate", 100);
    assert.ok(replies >= 1 && replies <= 25, `${replies} replies to 100 requests`);
    assert.equal(await countReplies({ ...UDP, localAddress: "10.99.1.211" }, "binding", 5), 0);
});

test("idle connections from one address do not keep members out", async () => {
    const call = await client();
    assert.equal((await call.allocate(credentials.valid)).code, 0);
    assert.equal(await call.permit(SFU), 0);
    const flood = async (host, addresses) => {
        const sockets = await Promise.all(Array.from({ length: 600 }, (_, i) => new Promise(resolve => {
            const socket = net.connect({ host, port: i % 2 ? 3478 : 5349, localAddress: addresses[i % addresses.length] });
            socket.once("connect", () => resolve(socket)).on("error", () => resolve(null));
        })));
        return sockets.filter(Boolean);
    };
    const idle = await flood(HOST, ["10.99.1.212"]);
    // Two addresses in one /64 are one host.
    const idle6 = await flood(IPV6.host, ["2001:db8:1::3", "2001:db8:1::4"]);
    // Six networks of one home line, which could open 64 connections each.
    const home6 = await flood(IPV6.host, [0, 1, 2, 3, 4, 5].map(i => `2001:db8:2:${i}::1`));
    assert.deepEqual([idle.length, idle6.length, home6.length], [64, 64, 256]);
    for (const url of [UDP, TCP, TLS, IPV6])
        assert.equal((await (await client(url)).allocate(credentials.valid)).code, 0, JSON.stringify(url));
    call.send(SFU, PORT, "during the flood");
    assert.equal(await call.receive(), "echo during the flood");
    // Room again as soon as the connections are gone.
    idle.forEach(socket => socket.destroy());
    idle6.forEach(socket => socket.destroy());
    home6.forEach(socket => socket.destroy());
    await sleep(200);
    const again = await flood(HOST, ["10.99.1.212"]);
    assert.ok(again.length > 0);
    again.forEach(socket => socket.destroy());
});

const connect = (localAddress, port = 3478) => new Promise(resolve => {
    const socket = net.connect({ host: HOST, port, localAddress });
    socket.once("connect", () => resolve(socket)).on("error", () => resolve(null));
});

// Coturn may need a moment to close what is over. A place that is never freed stays taken for a minute.
async function joins(url, stay = false) {
    for (const end = Date.now() + 15_000; ; await sleep(250)) {
        const turn = await client(url).catch(() => null);
        assert.ok(turn || Date.now() < end, "no room over TCP");
        if (!turn) continue;
        assert.equal((await turn.allocate(credentials.valid)).code, 0);
        // Otherwise it counts against the 24 relays of this member.
        if (!stay) assert.equal(await turn.refresh(0), 0);
        return turn;
    }
}

test("connections that are over take no place from others", async () => {
    // More than there are places, from one address and with both kinds of end.
    for (const end of ["destroy", "resetAndDestroy"]) for (let i = 0; i < 6600; i += 33) {
        await Promise.all(Array.from({ length: 33 }, async () => (await connect("10.99.1.211"))?.[end]()));
        await sleep(10);
    }
    await joins(TCP);
});

// The relay may open as many files as in its unit, see run.sh.
const files = () => readdirSync(`/proc/${readFileSync(`${dir}/run/turnserver.pid`, "utf8").trim()}/fd`).length;

const STRANGERS = [...Array.from({ length: 100 }, (_, i) => i + 100), 210, 211, 212].map(host => `10.99.1.${host}`);

// This address never hears that a connection is over, so it goes on sending.
const DEAF = "10.99.1.213";
// As an argument, because nftables 1.0.9 reads no rules from the socket that Node gives it as its input.
execFileSync("nft", [`add table ip deaf; add chain ip deaf input { type filter hook input priority filter; }; add rule ip deaf input ip daddr ${DEAF} tcp flags & (fin | rst) != 0 drop`]);

test("who goes on sending after the end takes no place either", async () => {
    const sockets = [];
    // A frame that is larger than any may be, so coturn ends the connection.
    const nonsense = Buffer.alloc(64);
    nonsense.writeUInt32BE(0x4001fff0);
    for (let i = 0; i < 5280; i += 33) {
        const some = (await Promise.all(Array.from({ length: 33 }, () => connect(DEAF)))).filter(Boolean);
        some.forEach(socket => socket.write(nonsense));
        await sleep(15);
        some.forEach(socket => socket.write("more"));
        sockets.push(...some);
    }
    assert.ok(sockets.length > 5000, `${sockets.length} connections`);
    await joins(TCP);
    sockets.forEach(socket => socket.destroy());
});

test("strangers at more than a hundred addresses leave room for calls over UDP", async () => {
    const call = await joins(TLS, true);
    assert.equal(await call.permit(SFU), 0);
    let open = 0;
    // Some places may still be taken by the last test, so go on until all are.
    for (let round = 0; round < 64 || open < 4950 && round < 200; round++) {
        if (round >= 64) await sleep(100);
        await Promise.all(STRANGERS.map(async address => {
            const socket = await connect(address, round % 2 ? 3478 : 5349);
            if (!socket) return;
            open++;
            socket.resume().on("close", () => open--);
        }));
    }
    await sleep(500);
    assert.ok(open > 4800 && open <= 5000, `${open} connections stay open`);
    assert.ok(files() < 6000, `${files()} files are open`);
    // A refused sender who goes on does not get in.
    const before = files();
    const refused = await Promise.all(Array.from({ length: 60 }, () => connect(DEAF)));
    for (let i = 0; i < 3; i++) {
        refused.forEach(socket => socket?.write("more"));
        await sleep(200);
    }
    assert.ok(files() < before + 10, `${files() - before} refused senders got in`);
    refused.forEach(socket => socket?.destroy());
    for (let i = 0; i < 5; i++) await joins(UDP);
    call.send(SFU, PORT, "while full");
    assert.equal(await call.receive(), "echo while full");
    // Who opens no relay has to go, and then there is room over TCP as well.
    for (const end = Date.now() + 40_000; open && Date.now() < end;) await sleep(500);
    assert.equal(open, 0);
    await joins(TCP);
});

test("who never answers, as with a forged address, takes no place", async () => {
    execFileSync("nft", ["add", "rule", "ip", "deaf", "input", "ip", "saddr", HOST, "ip", "daddr", "!=", CLIENT, "tcp", "sport", "3478", "drop"]);
    const sockets = [];
    for (let round = 0; round < 64; round++) {
        sockets.push(...STRANGERS.map(localAddress => net.connect({ host: HOST, port: 3478, localAddress }).on("error", () => {})));
        await sleep(15);
    }
    // By then each of them has sent its first packet again.
    await sleep(2500);
    assert.ok(sockets.every(socket => socket.connecting));
    await joins({ ...TCP, localAddress: CLIENT });
    sockets.forEach(socket => socket.destroy());
    execFileSync("nft", ["delete", "table", "ip", "deaf"]);
});

test("a client that breaks its connection or sends nonsense leaves the relay working", async () => {
    // run.sh looks for this client in the log.
    for (const url of [TCP, TLS]) {
        const turn = await client(url);
        assert.equal((await turn.allocate(credentials.valid)).code, 0);
        turn.reset();
        const confused = await client(url);
        assert.equal((await confused.allocate(credentials.valid)).code, 0);
        confused.sendNonsense();
    }
    await sleep(200);
    assert.equal((await (await client()).allocate(credentials.valid)).code, 0);
});

test("only the relay reaches the SFU, even on a host that forwards packets", async () => {
    assert.equal(await direct(SFU, "direct to the SFU"), null);
    assert.equal(await direct(RELAY, "direct to the relay address"), null);
    assert.deepEqual([...new Set(log("sfu").filter(entry => entry.from).map(entry => entry.from))], [RELAY]);
    assert.ok(!everywhere().some(entry => entry.text?.startsWith("direct ")));
});

test("an accepted credential is refused once its lease is over", async () => {
    assert.equal(earlyResult.code, 0);
    // Coturn still accepts the second in the name.
    const end = (Number(credentials.short.username.split(":")[0]) + 1) * 1000;
    await sleep(Math.max(0, end - Date.now()) + 50);
    assert.equal((await (await client()).allocate(credentials.short)).code, 401);
    // Documented limit: coturn checks the time only when a relay is opened, so
    // the SFU seat has to end the call.
    assert.equal(await early.refresh(), 0);
});
