// Runs inside the client network of run.sh, against the shipped configuration.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { TurnClient } from "./turn-client.mjs";

const dir = process.argv[2];
const HOST = "10.99.1.1", CLIENT = "10.99.1.2", OTHER = "10.99.2.2", PUBLIC = "203.0.113.10";
const RELAY = "10.213.77.1", SFU = "10.213.77.2", PORT = 9000;
const UDP = { host: HOST, port: 3478, transport: "udp" };
const TCP = { host: HOST, port: 3478, transport: "tcp" };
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

for (const [name, url] of Object.entries({ UDP, TCP, TLS }))
    test(`a gateway credential opens a relay to the SFU over ${name}`, async () => {
        const turn = await client(url);
        const result = await turn.allocate(credentials.valid);
        assert.equal(result.code, 0);
        assert.equal(result.relay.address, RELAY);
        assert.ok(result.relay.port >= 50000 && result.relay.port <= 50399);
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

test("one credential opens at most twelve relays", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, async () =>
        (await (await client()).allocate(credentials.quota)).code));
    assert.deepEqual(results, Array(12).fill(0));
    assert.equal((await (await client()).allocate(credentials.quota)).code, 486);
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
    const { expires_at: end } = credentials.short;
    assert.equal(end % 1000, 0);
    await sleep(Math.max(0, end - Date.now()) + 50);
    assert.equal((await (await client()).allocate(credentials.short)).code, 401);
    // Documented limit: coturn checks the time only when a relay is opened, so
    // the SFU seat has to end the call.
    assert.equal(await early.refresh(), 0);
});
