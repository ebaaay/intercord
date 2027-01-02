// Run by services/storage-mongo/tests/port/bot_delivery.rs in its private folder. A bot
// with the library's socket, which gets only what its token may read at that moment.
// The Rust side writes in the database through another worker between the steps.
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { createInterface } from "node:readline";

import WebSocket from "ws";

import { fail } from "../../services/storage-mongo/tests/port/failure.mjs";

const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const line = async () => JSON.parse((await input.next()).value);
const tell = text => process.stdout.write(text + "\n");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const headers = { host: "intercord.test", "x-forwarded-proto": "https" };
// The gateway looks at one channel every two seconds without any notice.
const LOOK = 5000;

async function main() {
    const start = await line(), got = [];
    let seq = null, session, resumed = 0, channels, socket;

    async function ask(method, path, authorization, body) {
        const outgoing = request({
            host: "127.0.0.1", port: start.port, method, path, agent: false,
            headers: { ...headers, "content-type": "application/json", authorization }
        });
        outgoing.end(body && JSON.stringify(body));
        const [response] = await once(outgoing, "response");
        let text = "";
        for await (const part of response) text += part;
        return { status: response.statusCode, body: JSON.parse(text) };
    }

    const post = async content => assert.equal((await ask("POST", start.messages, "Bearer " + start.member, { content, nonce: content.replaceAll(" ", "-") })).status, 200);
    const read = query => ask("GET", `/api/v10/channels/${start.channel}/messages${query}`, "Bot " + start.token);

    async function until(test) {
        const deadline = Date.now() + 20_000;
        while (!test()) {
            assert(Date.now() < deadline);
            await wait(20);
        }
    }

    function connect() {
        const mine = socket = new WebSocket(`ws://127.0.0.1:${start.port}/api/v10/gateway/live?v=10&encoding=json`, { headers });
        mine.on("error", () => {});
        // Right after its start the gateway has not heard from its worker yet and says 503.
        mine.on("close", () => { if (mine === socket && !session) setTimeout(connect, 250); });
        mine.on("message", data => {
            if (mine !== socket) return;
            const { op, t, s, d } = JSON.parse(data);
            const token = start.token;
            if (op === 10) mine.send(JSON.stringify(session ? { op: 6, d: { token, session_id: session, seq } } : { op: 2, d: { token, intents: 33281, properties: {} } }));
            if (s) seq = s;
            if (t === "READY") session = d.session_id;
            if (t === "GUILD_CREATE") channels = d.channels.map(channel => channel.name);
            if (t === "RESUMED") resumed++;
            if (t === "MESSAGE_CREATE") got.push(d);
        });
    }

    const texts = () => got.map(message => message.content);

    connect();
    await until(() => channels);
    // Neither the channel that it was not given nor the one that a rule hides from it.
    assert(channels.length === 1 && channels[0] === "general");
    tell("ready");

    // There are messages now that it may not see, in those channels and in two threads.
    await line();
    await post("plain");
    await until(() => got.length > 0);
    await wait(LOOK);
    assert.deepEqual(texts(), ["plain"]);
    tell("hidden");

    // One message is edited and one deleted before the bot is back.
    socket.terminate();
    tell("away");
    await line();
    connect();
    await until(() => resumed === 1);
    assert.deepEqual(texts(), ["plain", "final", "last"]);
    assert(got[1].edited_timestamp !== null && got[2].edited_timestamp === null);
    tell("edited");

    // A rule takes the channel away, somebody writes there, and it is given back.
    await line();
    await wait(LOOK);
    assert.equal((await read("")).status, 404);
    tell("closed");
    await line();
    await wait(LOOK);
    assert.equal(got.length, 3);
    await post("open again");
    await until(() => got.length > 3);
    await wait(LOOK);
    assert.deepEqual(texts(), ["plain", "final", "last", "open again"]);
    // What was written meanwhile is no event, and the bot can read it.
    const missed = await read("?after=" + got[2].id);
    assert.equal(missed.status, 200);
    assert.deepEqual(missed.body.map(message => message.content), ["open again", "while closed"]);
    assert.equal(resumed, 1);
    tell("opened");
}

try {
    await main();
    process.exit(0);
} catch (error) {
    fail(import.meta.url, error);
}
