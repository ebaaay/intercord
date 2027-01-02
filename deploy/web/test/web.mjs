// Run only under units.sh, as root, against the installed web server in its
// "behind" mode. The header CF-Connecting-IP chooses the client.
//   node web.mjs STEP WORK-FOLDER
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmodSync, chownSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const [step, work] = process.argv.slice(2);
const signIn = "id.unregisteredzone", community = "community.unregisteredzone";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cert = readFileSync("/etc/intercord-id/public/cert.pem"), key = readFileSync(join(work, "id-key.pem"));
const web = 418, signInSocket = "/run/intercord-id/web.sock", gatewaySocket = "/run/intercord-gateway/web.sock";
const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";
let next = 0;
// A new client for each call that does not name one.
const client = () => "198.51." + (++next >> 8) + "." + (next & 255);

async function call(host, path, { from = client(), method = "GET", headers = {}, body, port = web, agent = false } = {}) {
    const outgoing = request({
        host: "127.0.0.1", port, method, path, agent, signal: AbortSignal.timeout(20_000),
        headers: { host, "x-forwarded-proto": "https", "cf-connecting-ip": from, ...headers }
    });
    outgoing.end(body);
    const [response] = await once(outgoing, "response");
    return { status: response.statusCode, headers: response.headers, body: await text(response) };
}

// Two servers that say who they are and what they got.
async function standIns(answer = () => {}, pair = { cert, key }) {
    const seen = [], connections = new Set(), live = new Set();
    const handler = name => async (req, res) => {
        seen.push(name + " " + req.method + " " + req.url);
        connections.add(req.socket);
        await text(req);
        // The gateway knows who is a member. Here a header says so.
        if (req.headers["x-test-stranger"] && req.url.endsWith("/channels")) return res.writeHead(401).end('{"error":"Unauthorized"}');
        await answer(name, req, res);
        if (res.headersSent) return;
        res.writeHead(200, { "x-stand-in": name });
        res.end(JSON.stringify(req.headers));
    };
    const servers = [
        createTlsServer({ ...pair, minVersion: "TLSv1.3" }, handler("sign-in")),
        createServer(handler("community"))
    ];
    servers[1].on("upgrade", (req, socket) => {
        seen.push("community upgrade " + req.url);
        live.add(socket.on("error", () => {}));
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
        socket.on("data", data => socket.write(data));
    });
    for (const [i, path] of [signInSocket, gatewaySocket].entries()) {
        rmSync(path, { force: true });
        servers[i].listen(path);
        await once(servers[i], "listening");
        // The folder decides who gets in.
        chmodSync(path, 0o666);
    }
    return {
        seen, connections,
        async close() {
            for (const socket of live) socket.destroy();
            for (const server of servers) {
                server.closeAllConnections();
                await server[Symbol.asyncDispose]();
            }
        }
    };
}

// Open the connection for live changes, or the one of a call. Returns the socket or the refusal.
async function openLive(from, feature = "channels") {
    const path = feature === "bots" ? "/api/v10/gateway/live?v=10&encoding=json" : "/v1/communities/" + id + "/" + feature + "/live";
    const outgoing = request({
        host: "127.0.0.1", port: web, path, agent: false,
        headers: { host: community, "x-forwarded-proto": "https", "cf-connecting-ip": from, connection: "upgrade", upgrade: "websocket" }
    }).end();
    const [{ statusCode, socket }] = await Promise.race([once(outgoing, "upgrade"), once(outgoing, "response")]);
    if (statusCode === 101) return socket.on("error", () => {});
    outgoing.destroy();
    return statusCode;
}

// A request whose body never ends. Send a byte now and then to keep it open.
function endless(host, path, from, { extra = "", method = "POST", length = "Content-Length: 9000" } = {}) {
    const socket = connect(web, "127.0.0.1").on("error", () => {});
    socket.answer = "";
    socket.on("data", data => { socket.answer += data; });
    socket.write(method + " " + path + " HTTP/1.1\r\nHost: " + host + "\r\nX-Forwarded-Proto: https\r\nCF-Connecting-IP: " + from +
        "\r\nContent-Type: application/json\r\n" + length + "\r\n" + extra + "\r\n1");
    return socket;
}
const refusedWith = (sockets, status) => sockets.filter(({ answer }) => answer.startsWith("HTTP/1.1 " + status)).length;

const start = from => call(signIn, "/v1/native/attempts", {
    method: "POST", from, headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge: "x".repeat(200) })
});
const cookie = "__Host-IntercordBegin=" + "a".repeat(43);
const comeBack = (from, headers = { cookie }) => call(signIn, "/oauth/discord/callback?code=x&state=y&iss=z", { from, headers });
const uploadPath = "/v1/communities/" + id + "/attachments";

// How many of these requests at once are let through. The others must be told
// when to try again.
async function passed(times, run) {
    return allowed(await Promise.all(Array.from({ length: times }, run)));
}
// The same one after another. Only this gives an exact number: nginx checks a
// limit first and counts the request later, so each further worker process can
// let one more through. See ngx_http_limit_req_handler and _account in
// https://github.com/nginx/nginx/blob/release-1.24.0/src/http/modules/ngx_http_limit_req_module.c#L243
async function passedInTurn(times, run) {
    const answers = [];
    for (let i = 0; i < times; i++) answers.push(await run());
    return allowed(answers);
}
function allowed(answers) {
    for (const { status, headers } of answers) {
        if (status === 200) continue;
        assert.equal(status, 429);
        assert.match(headers["retry-after"], /^[1-9]$/);
        assert.equal(headers["cache-control"], "no-store");
    }
    return answers.filter(({ status }) => status === 200).length;
}
// One more may pass, because the limits refill while the test runs.
const about = (actual, expected, what) => assert.ok(actual >= expected && actual <= expected + 1, what + ": " + actual + " passed");

// The routes that the gateway itself names in its source.
function gatewayRoutes() {
    const folder = join(root, "services/elixir/gateway/lib/gateway");
    const source = readdirSync(folder, { recursive: true }).filter(name => name.endsWith(".ex"))
        .map(name => readFileSync(join(folder, name), "utf8")).join("\n");
    const found = new Set();
    for (const [, method, inside, tail, plain] of source.matchAll(/"(GET|POST|PUT|PATCH|DELETE)", (?:\{:community, "([^"]*)"( <> [^}]*)?\}|"([^"]+)")/g)) {
        const path = plain ?? "/v1/communities/" + id + inside + (tail ? "att-" + "a".repeat(64) : "");
        found.add(method + " " + path.replaceAll(":id", "general"));
    }
    return [...found];
}

const steps = {
    async paths() {
        const s = await standIns();
        const reaches = async (host, line, options) => {
            const [method, path] = line.split(" ");
            const valid = path.startsWith("/v1/native/attempts") ? { headers: { "content-type": "application/json" }, body: "x".repeat(200) } :
                path.startsWith("/oauth/") ? { headers: { cookie } } : {};
            const { status, headers } = await call(host, path, { method, ...valid, ...options });
            return status === 200 ? headers["x-stand-in"] : status;
        };
        for (const line of ["GET /", "GET /pair", "GET /failed", "POST /pair", "POST /sign-in", "POST /sign-out", "POST /consent",
            "GET /oauth/discord/callback?code=a&state=b&iss=c", "POST /v1/native/attempts", "POST /v1/native/redeem", "POST /v1/native/cancel"]) {
            assert.equal(await reaches(signIn, line), "sign-in", line);
            // The other name leads elsewhere, and to nothing of this service.
            assert.equal(await reaches(community, line), 404, line);
        }
        const routes = gatewayRoutes();
        assert.ok(routes.length > 25, "too few routes found: " + routes.length);
        for (const line of routes.filter(route => route !== "GET /health")) {
            assert.equal(await reaches(community, line), "community", line);
            assert.equal(await reaches(signIn, line), 404, line);
        }
        const reactions = "/v1/communities/" + id + "/channels/general/messages/msg-1/reactions";
        const thumb = "%F0%9F%91%8D";
        const target = "m_" + "a".repeat(43);
        for (const [method, path] of [
            ["PUT", reactions + "/" + thumb + "/@me"],
            ["DELETE", reactions + "/%23%EF%B8%8F%E2%83%A3/@me"],
            ["DELETE", reactions + "/" + thumb + "/" + target],
            ["DELETE", reactions + "/" + thumb],
            ["DELETE", reactions],
            ["GET", reactions + "/" + thumb + "?after=" + target]
        ]) {
            const line = method + " " + path;
            assert.equal(await reaches(community, line), "community", line);
            assert.equal(s.seen.at(-1), "community " + line);
            assert.equal(await reaches(signIn, line), 404, line);
        }
        assert.equal(await reaches(community, "PUT " + reactions + "/" + thumb + "/@them"), 404);
        for (const path of ["/api/v10/guilds/123/onboarding", "/api/v10/guilds/123/onboarding-responses"]) {
            for (const method of ["GET", "PUT"]) {
                assert.equal(await reaches(community, method + " " + path), "community", method + " " + path);
                assert.equal(await reaches(signIn, method + " " + path), 404);
            }
            for (const method of ["HEAD", "POST", "PATCH", "DELETE", "OPTIONS"]) assert.equal(await reaches(community, method + " " + path), 404);
            for (const wrong of ["?a=1", "/", "/7"]) assert.equal(await reaches(community, "GET " + path + wrong), 404);
            assert.equal(await reaches(community, "GET " + path.replace("123", "0123")), 404);
            assert.equal(await reaches(community, "GET " + path.replace("onb", "%6Fnb")), 404);
        }
        for (const user of ["@me", "7"]) {
            const path = "/api/v10/guilds/123/voice-states/" + user;
            assert.equal(await reaches(community, "PATCH " + path), "community");
            assert.equal(await reaches(signIn, "PATCH " + path), 404);
            for (const line of ["GET " + path, "POST " + path, "DELETE " + path, "PATCH " + path + "?a=1", "PATCH " + path + "/", "PATCH " + path.replace("123", "0123")])
                assert.equal(await reaches(community, line), 404, line);
        }
        for (const wrong of ["", "/", "/@them", "/07", "/%40me"]) assert.equal(await reaches(community, "PATCH /api/v10/guilds/123/voice-states" + wrong), 404);
        for (const path of ["/api/v10/guilds/123", "/api/v10/channels/123/messages?limit=4&before=7"]) {
            assert.equal(await reaches(community, "GET " + path), "community");
            assert.equal(s.seen.at(-1), "community GET " + path);
            assert.equal(await reaches(signIn, "GET " + path), 404);
            for (const method of ["HEAD", "POST", "PATCH", "DELETE", "OPTIONS"]) {
                // The banner, and the message of a bot.
                if (method === (path.endsWith("/guilds/123") ? "PATCH" : "POST")) assert.equal(await reaches(community, method + " " + path), "community");
                else assert.equal(await reaches(community, method + " " + path), 404);
            }
        }
        // A bot names its token in this header, and nothing else says that it is one.
        for (const path of ["/api/v10/users/@me", "/api/v10/gateway/bot", "/api/v10/gateway/live?v=10&encoding=json"]) {
            assert.equal(await reaches(community, "GET " + path, { headers: { authorization: "Bot x" } }), "community");
            assert.equal(s.seen.at(-1), "community GET " + path);
            assert.equal(await reaches(signIn, "GET " + path), 404);
            for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) assert.equal(await reaches(community, method + " " + path), 404);
            for (const wrong of [path.replace("/v10/", "/v9/"), path.replace("/api/", "/%61pi/"), path.split("?")[0] + "/", path.split("?")[0] + "/x"]) {
                assert.equal(await reaches(community, "GET " + wrong), 404, wrong);
            }
        }
        for (const path of ["/api/v10/users/@me?a=1", "/api/v10/users/7", "/api/v10/gateway", "/api/v10/gateway/bot?a=1", "/api/v10/gateway/live", "/api/v10/channels/123"]) {
            assert.equal(await reaches(community, "GET " + path), 404, path);
        }
        const sent = await call(community, "/api/v10/channels/123/messages", { method: "POST", headers: { authorization: "Bot x", "content-type": "application/json" }, body: "{}" });
        assert.equal(JSON.parse(sent.body).authorization, "Bot x");
        for (const path of ["/api/v10/guilds/123/emojis", "/api/v10/guilds/123/emojis/7", "/api/v10/guilds/123/stickers", "/api/v10/guilds/123/stickers/7"]) {
            for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
                assert.equal(await reaches(community, method + " " + path), "community", method + " " + path);
                assert.equal(await reaches(signIn, method + " " + path), 404);
            }
            for (const method of ["HEAD", "PUT", "OPTIONS"]) assert.equal(await reaches(community, method + " " + path), 404);
        }
        assert.equal(await reaches(community, "PATCH /api/v10/guilds/123/roles/7"), "community");
        for (const line of ["GET /api/v10/guilds/123/roles/7", "DELETE /api/v10/guilds/123/roles/7", "PATCH /api/v10/guilds/123/roles",
            "PATCH /api/v10/guilds/123/roles/07", "PATCH /api/v10/guilds/123/roles/7?a=1", "PATCH /api/v10/guilds/123/roles/%37"]) {
            assert.equal(await reaches(community, line), 404, line);
        }
        for (const path of ["/api/v10/guilds/123/members", "/api/v10/guilds/0123", "/api/v10/guilds/123/emojis/07", "/api/v10/guilds/123/emojis/7/8", "/api/v10/guilds/123/emojis?a=1", "/api/v10/guilds/123/%65mojis", "/api/v10/guilds/123/stickers/07", "/api/v10/guilds/123/stickers/7/8", "/api/v10/guilds/123/stickers?a=1", "/api/v10/guilds/123/%73tickers", "/api/v10/channels/123/messages/7", "/api/v10/guilds/%31", "/api/v10/guilds/123/../123"]) {
            assert.equal(await reaches(community, "GET " + path), 404);
        }
        console.log(routes.length + " gateway routes");
        const before = s.seen.length;
        for (const path of ["/health", "/v1/communities", "/v1/communities/" + id + "/../../../health", "/v1/communities/" + id + "/%2e%2e/health",
            "/%68ealth", "//health", "/v1/channels/a/b/messages", "/index.html", "/.env", "/v1/communities/" + id + "/channels%0a"]) {
            assert.notEqual(await reaches(community, "GET " + path), "community", path);
        }
        for (const path of ["/health", "/v1/native", "/v1/native/attempts/", "/pair/", "/PAIR", "/oauth/discord/callback/x", "/.well-known/communities"]) {
            assert.equal(await reaches(signIn, "GET " + path), 404, path);
        }
        // Names that are not ours, and requests that did not come over HTTPS.
        for (const host of ["other.unregisteredzone", "127.0.0.1", "x." + community, community + ".other", signIn + ":418", community + ":418", "", community + "@" + signIn]) {
            const { status } = await call(host, "/.well-known/communities");
            assert.ok([400, 404].includes(status), host + " " + status);
            assert.ok([400, 404].includes((await call(host, "/pair")).status), host);
        }
        for (const proto of ["http", ""]) assert.equal((await call(community, "/.well-known/communities", { headers: { "x-forwarded-proto": proto } })).status, 404);
        const bare = connect(web, "127.0.0.1").on("error", () => {});
        bare.end("GET /pair HTTP/1.0\r\nX-Forwarded-Proto: https\r\n\r\n");
        assert.match(await text(bare), /^HTTP\/1\.1 404/);
        assert.equal(s.seen.length, before, "a refused request reached a service: " + s.seen.slice(before));

        const { body } = await call(community, "/.well-known/communities", { headers: { "x-forwarded-for": "192.0.2.1", expect: "" } });
        const headers = JSON.parse(body);
        assert.deepEqual([headers.host, headers["x-forwarded-proto"], headers["x-forwarded-for"]], [community, "https", undefined]);
        // nginx asks for this route before it accepts a file.
        assert.ok(routes.includes("GET /v1/communities/" + id + "/channels"));
        await s.close();
    },

    // One client, one IPv6 /64 and one /48.
    async clients() {
        const s = await standIns();
        about(await passed(20, () => start("203.0.113.9")), 10, "starts from one address");
        const first = await passedInTurn(20, () => start("2001:db8:1:1::1"));
        about(first, 10, "starts from one /64");
        // It is one client however the address is written. The next /64 is not,
        // but only 15 pass for the whole /48.
        const extra = await passedInTurn(3, () => start("2001:db8:1:1:ffff:1:2:3"));
        assert.ok(first + extra <= 11, "starts from another address of the /64: " + extra + " passed");
        const rest = await passedInTurn(12, () => start("2001:db8:1:2::1"));
        assert.equal(first + extra + rest, 15, "starts from one /48");
        about(await passed(20, () => comeBack("203.0.113.9")), 10, "returns from one address");
        await s.close();
    },

    async returns() {
        const s = await standIns();
        const first = await passedInTurn(20, () => comeBack("2001:db8:2:1::1"));
        assert.equal(first, 10, "returns from one /64");
        const rest = await passedInTurn(10, () => comeBack("2001:db8:2:2::1"));
        assert.equal(first + rest, 15, "returns from one /48");
        await delay(3000);
        const refill = await passed(5, () => comeBack("2001:db8:2:2::1"));
        assert.ok(refill <= 1, "the /48 return limit refilled too far: " + refill);
        assert.equal((await comeBack()).status, 200, "another /48 can still return");
        await s.close();
    },

    // Requests at the same moment get one more at most, with two worker processes.
    async together() {
        const s = await standIns();
        let i = 0;
        about(await passed(30, () => start("2001:db8:3:" + (i++ % 10) + "::1")), 15, "starts at once from one /48");
        await s.close();
    },

    // The service takes 64 connections. The web server leaves half of them free.
    async places() {
        const waiting = [];
        const s = await standIns(name => name === "sign-in" && new Promise(done => waiting.push(done)));
        const pages = Array.from({ length: 45 }, () => call(signIn, "/pair"));
        await delay(1500);
        assert.equal(waiting.length, 32, "requests at once: " + waiting.length);
        for (const done of waiting) done();
        const results = (await Promise.all(pages)).map(({ status }) => status);
        assert.deepEqual([results.filter(status => status === 200).length, results.filter(status => status === 503).length], [32, 13]);
        await s.close();
    },

    // 40 /64 of one /48 open 50 pages and ask for 200 results a second, more than
    // everybody together may. The requests come one by one, so that no gap
    // between them helps the others. They still get both.
    async networks() {
        const s = await standIns();
        const ask = from => call(signIn, "/v1/native/redeem", { method: "POST", from });
        let count = 0;
        const began = Date.now();
        const attack = setInterval(() => {
            for (const due = (Date.now() - began) / 4; count < due; count++) {
                const from = "2001:db8:66:" + (count % 40).toString(16) + "::1";
                (count % 5 ? ask(from) : call(signIn, "/pair", { from })).catch(() => {});
            }
        }, 4);
        await delay(8000);
        for (let i = 0; i < 12; i++) {
            const from = client();
            assert.deepEqual([(await call(signIn, "/pair", { from })).status, (await ask(from)).status], [200, 200], "person " + i);
            await delay(500);
        }
        clearInterval(attack);
        await delay(500);
        await s.close();
    },

    // Bytes in an address that are line breaks must not split or join clients.
    async bytes() {
        const s = await standIns();
        about(await passed(20, () => start("2001:db8:a0a:a0a::a0a")), 10, "starts");
        assert.ok(await passed(2, () => start("2001:db8:a0a:a0a:a0a::1")) <= 1);
        assert.equal(await passed(1, () => start("2001:db8:a0a:a0b::1")), 1);
        await s.close();
    },

    // Requests that the service would refuse do not use up the limits of others.
    async useless() {
        const s = await standIns();
        for (let i = 0; i < 100; i++) {
            const back = await comeBack(client(), i % 2 ? {} : { cookie: "__Host-IntercordBegin=short; other=" + "a".repeat(43) });
            assert.deepEqual([back.status, back.headers.location], [303, "/failed"]);
            for (const options of [{}, { method: "POST" }, { method: "POST", body: "x".repeat(200) }, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }]) {
                assert.ok([400, 404].includes((await call(signIn, "/v1/native/attempts", options)).status));
            }
        }
        assert.deepEqual(s.seen, []);
        about(await passed(60, () => start()), 31, "starts from everybody");
        about(await passed(60, () => comeBack()), 16, "returns from everybody");
        const { status, headers, body } = await comeBack();
        assert.deepEqual([status, headers["content-type"]], [429, "text/plain"]);
        assert.match(body, /^Too many people are signing in right now\. Please wait a moment/);
        await s.close();
    },

    // Ten /64 of one /48 send two valid requests a second. Others still get in.
    async lockout() {
        const s = await standIns();
        let on = true;
        const attack = [start, comeBack].map(async run => {
            for (let i = 0; on; i++) {
                await run("2001:db8:77:" + i % 10 + "::1");
                await delay(500);
            }
        });
        await delay(25_000);
        for (let i = 0; i < 8; i++) {
            assert.deepEqual([(await start()).status, (await comeBack()).status], [200, 200], "person " + i);
            await delay(1000);
        }
        on = false;
        await Promise.all(attack);
        await s.close();
    },

    // Five people behind one address sign in at the same time.
    async people() {
        const s = await standIns(), from = "203.0.113.20", refused = [];
        const step = async run => {
            const { status } = await run;
            if (status !== 200) refused.push(status);
            await delay(400);
        };
        const page = (path, method = "GET") => step(call(signIn, path, { from, method, headers: { cookie } }));
        await Promise.all(Array.from({ length: 5 }, async () => {
            await step(start(from));
            let waiting = true;
            const app = (async () => {
                while (waiting) {
                    await step(call(signIn, "/v1/native/redeem", { method: "POST", from }));
                    await delay(600);
                }
            })();
            await page("/pair");
            await page("/sign-in", "POST");
            await step(comeBack(from));
            await page("/pair");
            await page("/pair", "POST");
            await page("/consent", "POST");
            await delay(3000);
            waiting = false;
            await app;
        }));
        assert.deepEqual(refused, []);
        await s.close();
    },

    async community() {
        const stream = "/v1/public/live/general";
        const s = await standIns((name, req, res) => {
            if (name !== "community" || req.url !== stream) return;
            assert.equal(req.headers["x-intercord-live-address"], "203.0.113.32");
            for (const header of ["cookie", "authorization", "referer", "upgrade"]) {
                assert.equal(req.headers[header], undefined, header);
            }
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.write('{"op":"ready"}\n');
        });
        let total = 0;
        for (let i = 0; i < 6; i++) total += await passed(30, () => call(community, "/.well-known/communities", { from: "203.0.113.30" }));
        assert.ok(total >= 60 && total <= 110, "one client: " + total);
        assert.equal((await call(community, "/.well-known/communities")).status, 200);
        // Requests at once from one client, another one for each host: both hosts count in the same zone,
        // and the web server may still count the first requests for a moment after they are gone.
        for (const [host, path, most, from] of [[community, "/v1/channels/general/messages", 40, "203.0.113.31"], [signIn, "/v1/native/redeem", 20, "203.0.113.33"]]) {
            const open = Array.from({ length: most + 5 }, () => endless(host, path, from));
            await delay(1000);
            const refused = refusedWith(open, 429);
            for (const socket of open) socket.destroy();
            // The limit for requests a second may refuse some of them earlier.
            assert.ok(open.length - refused <= most && open.length - refused >= most - 5, path + ": " + refused + " of " + open.length + " refused");
        }
        // A call has such a connection as well.
        const signals = await openLive("203.0.113.34", "voice");
        assert.equal(typeof signals, "object", "the voice socket was not upgraded: " + signals);
        assert.equal(s.seen.at(-1), "community upgrade /v1/communities/" + id + "/voice/live");
        signals.destroy();
        // They have no request body, whatever a client announces.
        for (const [index, path] of ["/v1/communities/" + id + "/channels/live", "/v1/communities/" + id + "/voice/live", stream, "/api/v10/gateway/live?v=10&encoding=json"].entries()) {
            for (const [part, length] of ["Content-Length: 9000", "Transfer-Encoding: chunked"].entries()) {
                const bodies = Array.from({ length: 12 }, () => endless(community, path, "203.0.113." + (40 + index * 2 + part), { method: "GET", length }));
                await delay(500);
                assert.equal(refusedWith(bodies, 400), 12, path + " took a request with a body: " + length);
                for (const socket of bodies) socket.destroy();
            }
        }
        // Connections for live changes. A quiet one stays open.
        const live = [];
        for (let i = 0; i < 12; i++) live.push(await openLive("203.0.113.32"));
        assert.deepEqual(live.slice(10), [429, 429]);
        // Calls have places of their own, so this client can still make some.
        const calls = [];
        for (let i = 0; i < 22; i++) calls.push(await openLive("203.0.113.32", "voice"));
        assert.deepEqual(calls.filter(socket => typeof socket === "number"), [429, 429]);
        for (const socket of calls.slice(0, 20)) socket.destroy();
        // Bots as well, and theirs are not those of requests either.
        const bots = [];
        for (let i = 0; i < 12; i++) bots.push(await openLive("203.0.113.32", "bots"));
        assert.deepEqual(bots.filter(socket => typeof socket === "number"), [429, 429]);
        assert.ok(s.seen.includes("community upgrade /api/v10/gateway/live?v=10&encoding=json"));
        for (const socket of bots.slice(0, 10)) socket.destroy();
        // Room for more than the 128 strangers that the gateway keeps, with an end.
        const crowd = [];
        for (let i = 0; i < 520; i++) crowd.push(await openLive("203.0.114." + (i >> 3), "bots"));
        assert.deepEqual(crowd.map(socket => typeof socket === "number" ? socket : 101), Array.from({ length: 520 }, (_, i) => i < 512 ? 101 : 429));
        for (const socket of crowd.slice(0, 512)) socket.destroy();
        // Somebody who comes again and again gets one new connection a second.
        let came = 0;
        for (let i = 0; i < 30; i++) {
            const socket = await openLive("203.0.113.38", "bots");
            if (typeof socket === "number") { assert.equal(socket, 429); continue; }
            came++;
            socket.destroy();
            await once(socket, "close");
        }
        assert.ok(came >= 11 && came <= 14, came + " of 30 connections in a row");
        // With all addresses of one /48 it is not much more, and another network has its own.
        const wide = [];
        for (let i = 0; i < 60; i++) wide.push(await openLive("2001:db8:77:" + i.toString(16) + "::1", "bots"));
        const entered = wide.filter(socket => typeof socket !== "number");
        assert.ok(entered.length >= 31 && entered.length <= 40, entered.length + " of 60 connections from one /48");
        assert.ok(wide.every(socket => typeof socket !== "number" || socket === 429));
        const beside = await openLive("2001:db8:78::1", "bots");
        assert.notEqual(typeof beside, "number");
        for (const socket of [...entered, beside]) socket.destroy();
        // And calls leave room for views and requests.
        const talkers = [];
        for (let i = 0; i < 20; i++) talkers.push(await openLive("203.0.113.35", "voice"));
        const view = await openLive("203.0.113.35");
        assert.equal(typeof view, "object", "calls took the place of a view: " + view);
        const asking = Array.from({ length: 35 }, () => endless(community, "/v1/channels/general/messages", "203.0.113.35"));
        await delay(1000);
        assert.equal(refusedWith(asking, 429), 0, "calls took the places of requests");
        for (const socket of [...talkers, view, ...asking]) socket.destroy();
        // Receive data while the upstream is still open and the socket limit
        // for member notices at this address is already full.
        const streams = [];
        for (let i = 0; i < 11; i++) {
            const outgoing = request({
                host: "127.0.0.1", port: web, path: stream, agent: false, signal: AbortSignal.timeout(3000),
                headers: { host: community, "x-forwarded-proto": "https", "cf-connecting-ip": "203.0.113.32",
                    cookie: "bait=fake", authorization: "Bearer fake", referer: "https://discord.com",
                    "x-intercord-live-address": "192.0.2.99" }
            }).end();
            const [response] = await once(outgoing, "response");
            assert.equal(response.statusCode, i < 10 ? 200 : 429);
            if (i < 10) {
                const [first] = await once(response, "data", { signal: AbortSignal.timeout(2000) });
                assert.equal(first.toString(), '{"op":"ready"}\n');
            }
            streams.push(outgoing);
        }
        for (const outgoing of streams) outgoing.destroy();
        for (const path of [stream + "/extra", stream + "_", "/v1/public/live", "/v1/channels/general/live"]) {
            assert.equal((await call(community, path)).status, 404);
        }
        assert.equal((await call(community, stream, { method: "POST" })).status, 404);
        await delay(12_000);
        for (const socket of live.slice(0, 10)) {
            socket.write("still here");
            const [data] = await once(socket, "data", { signal: AbortSignal.timeout(2000) });
            assert.equal(data.toString(), "still here");
            socket.destroy();
        }

        // The way to the gateway is reused, the one to the sign-in service is not.
        s.connections.clear();
        for (let i = 0; i < 20; i++) assert.equal((await call(community, "/.well-known/communities", { from: "203.0.113.40" })).status, 200);
        assert.ok(s.connections.size <= 4, "connections to the gateway: " + s.connections.size);
        await s.close();
        // Nobody listens now.
        const down = await call(community, "/.well-known/communities");
        assert.deepEqual([down.status, down.headers["retry-after"]], [503, "2"]);
        const page = await call(signIn, "/pair");
        assert.equal(page.status, 503);
        assert.match(page.body, /^Sign-in is not available right now\. Please wait a moment/);
    },

    async icon() {
        const s = await standIns();
        const base = "/v1/communities/" + id;
        const put = (size, headers) => call(community, base + "/settings/icon", {
            method: "PUT", headers: { "content-length": size, ...headers }, body: Buffer.alloc(size)
        });
        assert.equal((await put(2 * 1024 * 1024)).status, 200);
        assert.equal((await put(2 * 1024 * 1024 + 1)).status, 413);
        assert.equal((await put(500_000, { "x-test-stranger": "1" })).status, 401);
        assert.equal((await call(community, base + "/icon/" + "a".repeat(32))).status, 200);
        assert.equal(s.seen.filter(line => line === "community PUT " + base + "/settings/icon").length, 1);
        for (const [method, path, most] of [["POST", "/api/v10/guilds/123/emojis", 512], ["PATCH", "/api/v10/guilds/123/roles/7", 512],
            ["POST", "/api/v10/guilds/123/stickers", 720], ["PATCH", "/api/v10/guilds/123", 720], ["POST", "/api/v10/channels/123/messages", 64]]) {
            const add = size => call(community, path, { method, headers: { "content-length": size }, body: Buffer.alloc(size) });
            assert.equal((await add(most * 1024)).status, 200);
            assert.equal((await add(most * 1024 + 1)).status, 413);
        }
        await s.close();
    },

    async onboarding() {
        const s = await standIns();
        for (const [path, limit] of [["onboarding", 192 * 1024], ["onboarding-responses", 16 * 1024]]) {
            const put = size => call(community, "/api/v10/guilds/123/" + path, {
                method: "PUT", headers: { "content-length": size }, body: Buffer.alloc(size)
            });
            assert.equal((await put(limit)).status, 200);
            assert.equal((await put(limit + 1)).status, 413);
        }
        await s.close();
    },

    async automod() {
        const s = await standIns();
        try {
            const path = "/v1/communities/" + id + "/automod";
            const ids = Array.from({ length: 50 }, (_, i) => String(i).padEnd(128, "a"));
            const common = {
                name: "한".repeat(100), enabled: true, custom_message: "한".repeat(150),
                exempt_roles: ids.slice(0, 20), exempt_channels: ids
            };
            const full = Array(100).fill("🛠".repeat(60));
            const rules = Array.from({ length: 6 }, (_, i) => ({
                ...common, id: String(i).padEnd(128, "w"), trigger_type: 1, keyword_filter: full, allow_list: full
            }));
            rules.push({ ...common, id: "m".repeat(128), trigger_type: 5, keyword_filter: [], allow_list: [], mention_total_limit: 50 });
            const body = JSON.stringify({ revision: 1, rules, request_id: "save" });
            const bytes = Buffer.byteLength(body);
            assert.ok(bytes >= 347_849);
            const atSize = size => body + " ".repeat(size - bytes);
            const headers = { "content-type": "application/json" };
            assert.equal((await call(community, path, { method: "PUT", headers, body })).status, 200);
            assert.equal((await call(community, path, { method: "PUT", headers, body: atSize(512 * 1024) })).status, 200);
            assert.equal((await call(community, path, { method: "PUT", headers, body: atSize(512 * 1024 + 1) })).status, 413);
            assert.equal((await call(community, path + "/extra", { method: "PUT", headers, body })).status, 413);
            assert.deepEqual(s.seen, ["community PUT " + path, "community PUT " + path]);
            console.log("AutoMod PUT relays " + bytes + " bytes and refuses bodies over 512 KiB.");
        } finally {
            await s.close();
        }
    },

    async uploads() {
        const waiting = [];
        const s = await standIns(async (name, req) => {
            if (req.method === "POST") await new Promise(done => waiting.push(done));
        });
        const upload = headers => call(community, uploadPath, { method: "POST", headers, body: randomBytes(3_000_000) });
        // Unfinished files of members take no place at the gateway.
        const slow = Array.from({ length: 30 }, () => endless(community, uploadPath, client()));
        await delay(300);
        const uploads = Array.from({ length: 12 }, () => upload());
        const early = await Promise.race([Promise.all(uploads), delay(4000, "waiting")]);
        assert.equal(early, "waiting");
        assert.equal(waiting.length, 8, "uploads at once: " + waiting.length);
        for (const done of waiting.splice(0)) done();
        const results = (await Promise.all(uploads)).map(({ status }) => status).sort().join();
        assert.equal(results, "200,200,200,200,200,200,200,200,503,503,503,503");
        assert.equal(refusedWith(slow, 4), 0);
        for (const socket of slow) socket.destroy();
        assert.equal((await call(community, uploadPath, { method: "POST", body: Buffer.alloc(12_600_000) })).status, 413);
        assert.equal((await call(community, "/v1/channels/general/messages", { method: "POST", body: Buffer.alloc(300_000) })).status, 413);
        await delay(500);

        // Four files at once from one client, 128 from everybody.
        const many = Array.from({ length: 33 }, (_, i) => Array.from({ length: i ? 4 : 6 }, () => endless(community, uploadPath, "198.18.2." + i))).flat();
        await delay(1500);
        assert.equal(refusedWith(many.slice(0, 6), 429), 2, "one client");
        assert.equal(many.length - refusedWith(many, 429), 128, "everybody");
        for (const socket of many) socket.destroy();
        await s.close();
    },

    // Strangers who send files that never end, or who come back at once after
    // each refusal, take no place of a member.
    async strangers() {
        const s = await standIns(), stranger = "X-Test-Stranger: 1\r\n";
        const refused = await call(community, uploadPath, { method: "POST", headers: { "x-test-stranger": "1" }, body: randomBytes(3_000_000) });
        assert.equal(refused.status, 401);
        assert.deepEqual(s.seen.map(line => line.split(" ")[1]), ["GET"], "a stranger's file reached the gateway");
        // 16 /64 keep 64 of them open, one byte every second.
        let slow = [], on = true, opened = 0;
        const attack = (async () => {
            while (on) {
                slow = slow.filter(socket => !socket.destroyed);
                for (const socket of slow) socket.write("x");
                while (slow.length < 64) slow.push(endless(community, uploadPath, "2001:db8:99:" + (opened++ >> 2) % 16 + "::1", { extra: stranger }));
                await delay(1000);
            }
        })();
        await delay(1000);
        const answers = [];
        for (let i = 0; i < 20; i++) {
            answers.push((await call(community, uploadPath, { method: "POST", body: randomBytes(100_000) })).status);
            await delay(1000);
        }
        on = false;
        await attack;
        for (const socket of slow) socket.destroy();
        console.log("64 slow files of strangers, renewed " + opened + " times. Files of a member: " + answers.join(" "));
        assert.ok(answers.every(status => status === 200));
        // 64 /64 of one /48 and 64 other addresses, each with four at a time.
        slow = Array.from({ length: 512 });
        opened = 0;
        const again = setInterval(() => slow.forEach((socket, i) => {
            if (socket && !socket.answer && !socket.destroyed) return;
            const place = i >> 2;
            slow[i] = endless(community, uploadPath, place < 64 ? "2001:db8:98:" + place + "::1" : "198.18.9." + place, { extra: stranger });
            // Do not end the one before. nginx still reads from it.
            if (socket) setTimeout(() => socket.destroy(), 6000);
            opened++;
        }), 500);
        await delay(2000);
        const others = [];
        for (let i = 0; i < 15; i++) {
            others.push((await call(community, uploadPath, { method: "POST", body: randomBytes(100_000) })).status);
            await delay(500);
        }
        clearInterval(again);
        console.log(opened + " files of strangers who came back at once. Files of a member: " + others.join(" "));
        assert.ok(opened > 2000 && others.every(status => status === 200));
        assert.ok(s.seen.filter(line => line.startsWith("community POST")).length === 35, "a stranger's file reached the gateway");
        for (const socket of slow) socket.destroy();
        await s.close();
    },

    // Another program on the port of the sign-in service, with its own key.
    async certificate() {
        const s = await standIns(undefined, { cert: readFileSync(join(work, "other-cert.pem")), key: readFileSync(join(work, "other-key.pem")) });
        assert.equal((await call(signIn, "/pair")).status, 503);
        assert.deepEqual(s.seen, []);
        await s.close();
    },

    // New settings and certificates without a gap, and a restart with a short one.
    async reload() {
        const s = await standIns(), failed = [];
        let on = true, count = 0;
        const load = Array.from({ length: 10 }, async () => {
            while (on) {
                count++;
                await call(community, "/.well-known/communities").then(({ status }) => status !== 200 && failed.push(status), error => failed.push(error.code));
            }
        });
        assert.equal(typeof await openLive("203.0.113.70"), "object");
        for (let i = 0; i < 3; i++) {
            execFileSync("systemctl", ["reload", "intercord-web"]);
            await delay(1000);
        }
        on = false;
        await Promise.all(load);
        assert.deepEqual(failed, []);
        console.log("three reloads during " + count + " requests: none failed");
        await openLive("203.0.113.71");
        const began = Date.now(), restart = spawn("systemctl", ["restart", "intercord-web"]);
        await delay(200);
        while (await call(community, "/.well-known/communities").then(({ status }) => status !== 200, () => true)) await delay(50);
        const gap = Date.now() - began;
        console.log("a restart with an open connection takes " + gap + " ms");
        assert.ok(gap < 8000);
        if (restart.exitCode === null) await once(restart, "exit");
        await s.close();
    },

    // The two attacks from the review of #222, on the real sign-in service.
    async attacks() {
        let exchanges = 0;
        const discord = createServer(async (req, res) => {
            await text(req);
            if (req.url === "/api/oauth2/token") exchanges++;
            // Discord refuses a made-up code like this.
            res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid_grant"}');
        }).listen(9180, "127.0.0.1");
        await once(discord, "listening");
        const service = await realSignIn();
        const page = options => call(signIn, "/pair", options).then(({ status }) => status, () => "no answer");
        const direct = () => visit("/pair", undefined, { direct: true }).then(({ status }) => status, () => "no answer");
        for (let i = 0; await direct() !== 200; i++) {
            assert.ok(i < 100, "the sign-in service did not start");
            await delay(100);
        }
        const idle = (address, count, first) => Array.from({ length: count }, () => {
            const socket = (address === web ? connect(web, "127.0.0.1") : connect(address)).on("error", () => {});
            if (first) socket.write(first);
            return socket;
        });
        const end = async sockets => {
            for (const socket of sockets) socket.destroy();
            await delay(500);
        };

        // 1. One client with 64 idle connections.
        let sockets = idle(signInSocket, 64);
        await delay(500);
        assert.equal(await direct(), "no answer", "64 idle connections no longer block the service itself");
        console.log("64 idle connections straight to the service: it does not answer");
        await end(sockets);
        assert.equal(await direct(), 200);
        const from = "203.0.113.50";
        const half = "POST /v1/native/attempts HTTP/1.1\r\nHost: " + signIn + "\r\nX-Forwarded-Proto: https\r\nCF-Connecting-IP: " + from + "\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{";
        sockets = [...idle(web, 1000), ...idle(web, 500, "GET /pair HTTP/1.1\r\nHost:"), ...idle(web, 500, half)];
        await delay(1000);
        assert.equal(await page(), 200);
        assert.equal(await direct(), 200);
        console.log("2,000 idle or half-sent connections to the web server: both answer");
        await end(sockets);

        // 2. One client that returns from Discord with made-up codes, five with
        // each code of the app. It prepares them straight at the service, so
        // that only the limit for returns counts.
        const attack = async (times, options) => {
            const before = exchanges;
            let handle;
            for (let i = 0; i < times; i++) {
                if (i % 5 === 0) handle = await pairingCode();
                const { cookie: entered } = await visit("/pair", { handle }, { direct: true });
                const first = await visit("/pair", { cookie: entered }, { direct: true });
                const { location, cookie } = await visit("/sign-in", first, { direct: true });
                const state = new URL(location ?? "https://none/").searchParams.get("state");
                if (state) await visit("/oauth/discord/callback?" + new URLSearchParams({ code: "made-up", iss: "https://discord.com", state }), { cookie }, options);
            }
            return exchanges - before;
        };
        const open = await attack(40, { direct: true });
        assert.equal(open, 40, "straight to the service: " + open);
        const limited = await attack(40, { from: "203.0.113.60" });
        assert.ok(limited >= 1 && limited <= 12, "through the web server: " + limited);
        await delay(10_000);
        const spread = await attack(40, {});
        assert.ok(spread >= 1 && spread <= 22, "from many addresses: " + spread);
        console.log("40 made-up returns caused " + open + " requests to Discord without the web server, " + limited + " with it, " + spread + " when every request has another address");

        // 3. Visitors who open the page and go no further.
        for (let i = 0; i < 1000; i += 10) {
            const answers = await Promise.all(Array.from({ length: 10 }, () => visit("/pair", undefined, { direct: true })));
            assert.ok(answers.every(({ status, cookie }) => status === 200 && !cookie));
        }
        const entered = await visit("/pair", { handle: await pairingCode() });
        assert.equal(entered.status, 303);
        const { nonce, cookie } = await visit("/pair", entered);
        assert.match((await visit("/sign-in", { nonce, cookie })).location, /^https:\/\/discord\.com\//);
        console.log("1,000 visitors opened the page, and a sign-in still starts");
        service.kill("SIGTERM");
        await once(service, "exit");
        await discord[Symbol.asyncDispose]();
    },

    // The real gateway. A refused request whose body it did not read must not
    // disturb the next one on the same connection.
    async reuse() {
        const from = () => client();
        for (let i = 0; i < 30; i++) {
            const refused = await call(community, "/v1/channels/general/messages", { method: "POST", from: from(), headers: { "content-type": "application/json" }, body: Buffer.alloc(200_000, "x") });
            assert.ok(refused.status >= 400 && refused.status < 500, "status " + refused.status);
            const { status, body } = await call(community, "/.well-known/communities", { from: from() });
            assert.equal(status, 200, "after a refused request: " + status);
            assert.equal(JSON.parse(body).origin, "https://" + community);
        }
    }
};

// One page of the sign-in service, through the web server or straight to it.
async function visit(path, form, { direct = false, from } = {}) {
    const host = signIn, headers = {};
    let body;
    if (form?.cookie) headers.cookie = form.cookie;
    if (form?.nonce || form?.handle) {
        body = new URLSearchParams(form.handle ? { handle: form.handle } : { nonce: form.nonce }).toString();
        Object.assign(headers, { origin: "https://" + host, "content-type": "application/x-www-form-urlencoded", "content-length": body.length });
    }
    const method = body ? "POST" : "GET";
    let answer;
    if (direct) {
        const { request: secure } = await import("node:https");
        const outgoing = secure({ host: "127.0.0.1", socketPath: signInSocket, servername: host, ca: cert, path, method, agent: false, headers: { host, ...headers }, signal: AbortSignal.timeout(4000) });
        outgoing.end(body);
        const [response] = await once(outgoing, "response");
        answer = { status: response.statusCode, headers: response.headers, body: await text(response) };
    } else {
        answer = await call(host, path, { method, headers, body, ...from ? { from } : {} });
    }
    const cookie = answer.headers["set-cookie"]?.map(entry => entry.split(";")[0]).filter(entry => !entry.endsWith("=")).join("; ");
    return { status: answer.status, location: answer.headers.location, cookie: cookie || form?.cookie, nonce: answer.body.match(/name="nonce" value="([\w-]{43})"/)?.[1] };
}

// A sign-in that the app starts, straight at the service. Returns its code.
async function pairingCode() {
    const { request: secure } = await import("node:https");
    const body = JSON.stringify({ origin: "https://" + community, community_id: id, challenge: randomBytes(32).toString("base64url"), intent: "join" });
    const outgoing = secure({
        socketPath: signInSocket, servername: signIn, ca: cert, path: "/v1/native/attempts", method: "POST", agent: false,
        headers: { host: signIn, "content-type": "application/json", "content-length": body.length }, signal: AbortSignal.timeout(4000)
    });
    outgoing.end(body);
    const [response] = await once(outgoing, "response");
    const answer = await text(response);
    assert.equal(response.statusCode, 200, answer);
    return JSON.parse(answer).pairing_handle;
}

// The service with its own source. Only the way to discord.com is replaced.
async function realSignIn() {
    const folder = mkdtempSync(join(work, "sign-in-")), keys = join(folder, "keys");
    const [uid, gid] = ["-u", "-g"].map(flag => Number(execFileSync("id", [flag, "intercord-id"])));
    chmodSync(folder, 0o755);
    cpSync(join(root, "services/identity/src"), join(folder, "src"), { recursive: true });
    mkdirSync(join(folder, "node_modules/oauth4webapi"), { recursive: true });
    cpSync(join(root, "services/identity/node_modules/oauth4webapi"), join(folder, "node_modules/oauth4webapi-real"), { recursive: true });
    writeFileSync(join(folder, "node_modules/oauth4webapi/package.json"), '{"type":"module","exports":"./index.js"}');
    writeFileSync(join(folder, "node_modules/oauth4webapi/index.js"), `export * from "oauth4webapi-real";
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
    const answer = await real("http://127.0.0.1:9180" + new URL(url).pathname, init);
    const { status } = answer, headers = { "content-type": "application/json" };
    return Object.defineProperty(new Response(await answer.text(), { status, headers }), "url", { value: url });
};`);
    const seed = randomBytes(32), hash = data => createHash("sha256").update(data).digest("hex");
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
    const publicKey = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "jwk" }).x;
    const config = {
        mode: "provider", issuer: "https://" + signIn, origin: "https://" + community, domain: community, communityId: id, name: "Retro Games",
        clientId: "111222333444555666", socket: signInSocket, tlsSha256: hash(new X509Certificate(cert).raw), publicKeySha256: hash(Buffer.from(publicKey, "base64url"))
    };
    mkdirSync(keys);
    rmSync(signInSocket, { force: true });
    for (const [name, data] of Object.entries({
        "signing-key": seed, "member-key": randomBytes(32), "session-key": randomBytes(32), "cert.pem": cert, "key.pem": key,
        "identity.json": JSON.stringify(config) + "\n"
    })) {
        writeFileSync(join(keys, name), data, { mode: 0o400 });
        chownSync(join(keys, name), uid, gid);
    }
    chownSync(keys, uid, gid);
    chmodSync(keys, 0o500);
    return spawn(process.execPath, [join(folder, "src/startIdentity.mjs"), "--serve", keys], { uid, gid, env: {}, stdio: ["ignore", "inherit", "inherit"] });
}

await steps[step]();
console.log(step + ": ok");
process.exit(0);
