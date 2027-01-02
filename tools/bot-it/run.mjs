// Run by services/storage-mongo/tests/port/bot_client.rs in its private folder, with the
// real gateway, worker and MongoDB. Members write, the bot answers, and its connection is
// cut at the worst moments. The Rust side counts the answers in the database afterwards.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { request } from "node:http";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { fail } from "../../services/storage-mongo/tests/port/failure.mjs";
import { createRelay } from "./relay.mjs";

const here = dirname(fileURLToPath(import.meta.url)), dir = process.cwd();
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const line = async () => JSON.parse((await input.next()).value);
const tell = text => process.stdout.write(text + "\n");
const events = [];
let relay, bot, wake = () => {};

async function until(test, seconds = 30) {
    const deadline = Date.now() + seconds * 1000;
    while (!test()) {
        assert(Date.now() < deadline);
        await new Promise(resolve => {
            const timer = setTimeout(resolve, 250);
            wake = () => { clearTimeout(timer); resolve(); };
        });
    }
}

const seen = (event, content) => events.filter(entry => entry.event === event && (content === undefined || entry.content === content));

async function ask(method, path, authorization, body) {
    const outgoing = request({
        host: "127.0.0.1", port: relay.backend, method, path, agent: false,
        headers: { host: "intercord.test", "x-forwarded-proto": "https", "content-type": "application/json", authorization }
    });
    outgoing.end(body && JSON.stringify(body));
    const [response] = await once(outgoing, "response");
    response.resume();
    return response.statusCode;
}

async function member(start, content) {
    assert.equal(await ask("POST", start.messages, "Bearer " + start.member, { content, nonce: content.replaceAll(" ", "-") }), 200);
}

// The bot hears the question once and says that its answer is there.
async function answered(content) {
    await until(() => {
        const [message] = seen("message", content);
        return message && seen("answered").some(entry => entry.id === message.id);
    });
    assert.equal(seen("message", content).length, 1);
}

function startBot(token) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
        "-subj", "/CN=intercord.test", "-addext", "subjectAltName=DNS:intercord.test", "-keyout", dir + "/key.pem", "-out", dir + "/cert.pem"], { stdio: "ignore" });
    bot = spawn("unshare", ["--user", "--map-root-user", "--net", "--mount", "bash", here + "/inside.sh", dir], {
        detached: true, stdio: ["pipe", "pipe", "ignore"],
        env: { PATH: process.env.PATH, HOME: dir, LANG: "C.UTF-8", BOT_TOKEN: token }
    });
    createInterface({ input: bot.stdout }).on("line", text => {
        if (process.env.BOT_IT_LOG) appendFileSync(process.env.BOT_IT_LOG, text + "\n");
        events.push(JSON.parse(text));
        wake();
    });
}

async function main() {
    tell("waiting");
    const start = await line();
    relay = await createRelay(dir + "/relay.sock");
    relay.backend = start.port;
    startBot(start.token);
    await until(() => seen("ready").length === 1);
    const [{ user, bot: marked, guild, channels, canSend }] = seen("ready");
    assert(user === start.bot && marked === true && guild === start.name && canSend);
    assert(channels.length === 1 && channels[0] === "general");

    // A member took the digest of this bot's token for a sign-in of their own. It opens
    // nothing as a bot, and no token of a bot opens anything as a member.
    for (const [method, path] of [["GET", "/users/@me"], ["GET", "/gateway/bot"], ["GET", `/channels/${start.channel}/messages`], ["POST", `/channels/${start.channel}/messages`]]) {
        assert.equal(await ask(method, "/api/v10" + path, "Bot " + start.taken, method === "POST" ? { content: "not me" } : undefined), 401);
    }
    for (const token of [start.token, start.taken]) assert.equal(await ask("POST", start.messages, "Bearer " + token, { content: "not me", nonce: "n" }), 401);

    await member(start, "first");
    await answered("first");
    for (const moment of ["event", "post", "answer"]) {
        relay.cutAt = moment;
        await member(start, "cut at " + moment);
        await answered("cut at " + moment);
        assert(relay.cutAt === undefined);
    }
    // The library itself said so, and it signed in only once.
    assert(seen("resumed").length > 0);
    assert.equal(seen("identified").length, 1);
    tell("cuts");

    // The gateway is gone, and another one comes up. Old messages get no second answer.
    relay.backend = undefined;
    relay.cutAll();
    relay.backend = (await line()).port;
    await until(() => seen("identified").length === 2);
    await member(start, "after the restart");
    await answered("after the restart");
    for (const content of ["first", "cut at event", "cut at post", "cut at answer"]) assert.equal(seen("message", content).length, 1);
    tell("restarted");

    // Somebody took the token away through another worker.
    await line();
    await until(() => seen("ended").length === 1, 10);
    assert.equal(seen("ended")[0].code, 4004);
    bot.stdin.write("\n");
    await until(() => seen("me").length === 1);
    assert.equal(seen("me")[0].status, 401);
    await member(start, "nobody is there");
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.equal(seen("message", "nobody is there").length, 0);
    tell("ended");
}

let failed;
try {
    await main();
} catch (error) {
    failed = error;
}
if (bot?.pid) try { process.kill(-bot.pid, "SIGKILL"); } catch { /* It has ended. */ }
relay?.close();
if (failed) fail(import.meta.url, failed);
else process.exit(0);
