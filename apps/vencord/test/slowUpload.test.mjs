import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import https, { createServer } from "node:https";
import { registerHooks } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ephemeralTls } from "../../../services/identity/test/ephemeralTls.mjs";
import { createRuntime, modules } from "./componentRuntime.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { requestJson } = await import("../plugin/hostTransport.ts");
const { createMemberRoute } = await import("../plugin/memberRoute.ts");
const { createUploads, UPLOAD_MAX_MS, UPLOAD_PAUSE_MS } = await import("../plugin/uploads.ts");
hooks.deregister();
const { deliverDraft, stopUploads, uploadDraftAttachments } = modules["./draft"];

const host = "intercord.test", body = JSON.stringify({ data: "A".repeat(40_000_000) });

const hold = async () => () => {};
const holding = events => async () => () => events.push("released");

// A real connection, because the progress comes from what the line takes.
async function server(t, answer) {
    const tls = ephemeralTls(host);
    const listening = createServer(tls, answer);
    listening.listen(0, "127.0.0.1");
    await once(listening, "listening");
    t.after(() => {
        listening.closeAllConnections();
        listening.close();
    });
    const { port } = listening.address();
    return ({ signal, moved }) => requestJson({
        method: "POST", path: "/v1/communities/retro/attachments", hostname: "127.0.0.1", port, servername: host, ca: tls.ca, agent: false, signal,
        headers: { Host: host, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, signal, 1024, body, "secret-token", true, moved);
}

async function slowly(request) {
    for await (const chunk of request) await delay(chunk.length && 50);
}

function reply(response, status, doc) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(doc));
}

test("an upload follows what the host takes, and the whole file arrives", async t => {
    const read = Promise.withResolvers();
    let received = "";
    const send = await server(t, async (request, response) => {
        await read.promise;
        request.setEncoding("utf8");
        for await (const chunk of request) received += chunk;
        reply(response, 200, { ok: true });
    });
    const uploads = createUploads(), steps = [], total = Buffer.byteLength(body);
    const done = uploads.run("n", hold, given => send({ ...given, moved(sent, all) {
        given.moved(sent, all);
        assert.deepEqual(uploads.progress(["other", "n"]), { nonce: "n", sent, total: all });
        steps.push(sent);
    } }));
    while (!steps.length) await delay(5);
    await delay(300);
    assert.ok(steps.at(-1) < total, "the connection holds only a part while the host reads nothing");
    read.resolve();
    assert.deepEqual(await done, { ok: true });
    assert.equal(received, body);
    const sent = steps.slice(0, Math.ceil(total / 65_536));
    assert.deepEqual(sent, sent.map((_, index) => Math.min((index + 1) * 65_536, total)));
    assert.equal(uploads.progress(["n"]), null);
});

test("a stopped upload closes its connection and says so", async t => {
    let closed;
    const gone = new Promise(resolve => { closed = resolve; });
    // Reads too slowly for the upload to finish.
    const send = await server(t, request => slowly(request).catch(closed));
    const uploads = createUploads();
    const sending = uploads.run("n", hold, send);
    await assert.rejects(uploads.run("n", hold, send), /being uploaded already/);
    while (!uploads.progress(["n"])?.sent) await delay(5);
    uploads.stop(["other"]);
    assert.ok(uploads.progress(["n"]));
    uploads.stop(["n"]);
    await assert.rejects(sending, { message: "Upload stopped" });
    await gone;
});

test("an early refusal ends the upload", async t => {
    let closed;
    const gone = new Promise(resolve => { closed = resolve; });
    const send = await server(t, (request, response) => {
        request.socket.on("close", closed);
        slowly(request).catch(() => {});
        reply(response, 429, { error: "Too Many Requests", retryAfterMs: 2_000, reason: "burst" });
    });
    await assert.rejects(createUploads().run("n", hold, send), error => error.limited.retryAfterMs === 2_000);
    await gone;
});

test("only a pause or a very long time ends an upload", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    async function start() {
        let transfer;
        const sending = createUploads().run("n", hold, given => {
            transfer = given;
            return new Promise((_, reject) => given.signal.addEventListener("abort", () => reject(new Error("timed out"))));
        });
        sending.catch(() => {});
        for (let i = 0; i < 5; i++) await null;
        return { sending, transfer };
    }
    const paused = await start();
    for (let i = 1; i <= 5; i++) {
        t.mock.timers.tick(UPLOAD_PAUSE_MS - 1);
        assert.equal(paused.transfer.signal.aborted, false);
        paused.transfer.moved(i, 10);
    }
    t.mock.timers.tick(UPLOAD_PAUSE_MS);
    await assert.rejects(paused.sending, /timed out/);

    const silent = await start();
    t.mock.timers.tick(UPLOAD_PAUSE_MS);
    await assert.rejects(silent.sending, /timed out/, "nothing moved at all");

    const endless = await start();
    for (let ms = 0; ms < UPLOAD_MAX_MS - 10_000; ms += 10_000) {
        t.mock.timers.tick(10_000);
        endless.transfer.moved(1, 10);
    }
    assert.equal(endless.transfer.signal.aborted, false);
    t.mock.timers.tick(10_000);
    await assert.rejects(endless.sending, /timed out/);
});

test("an upload starts only once the session can last for it, and gives it back at every end", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const ready = Promise.withResolvers(), uploads = createUploads(), events = [];
    const waiting = uploads.run("n", () => ready.promise, async () => { events.push("sent"); return "ok"; });
    // Waiting for a renewal is no pause of the line.
    t.mock.timers.tick(UPLOAD_MAX_MS);
    ready.resolve(() => events.push("released"));
    assert.equal(await waiting, "ok");
    assert.deepEqual(events, ["sent", "released"]);

    const late = Promise.withResolvers();
    const stopped = uploads.run("n", () => late.promise, () => assert.fail("sent after the stop"));
    uploads.stop(["n"]);
    late.resolve(() => events.push("released"));
    await assert.rejects(stopped, { message: "Upload stopped" });
    await assert.rejects(uploads.run("n", holding(events), async () => { throw new Error("lost"); }), /lost/);
    await assert.rejects(uploads.run("n", async () => { throw new Error("no renewal"); }, () => assert.fail("sent")), /no renewal/);
    assert.equal(events.filter(event => event === "released").length, 3);
});

test("whatever the answer, nothing goes on after it", async () => {
    for (const end of [async () => "ok", async () => { throw new Error("refused"); }]) {
        let transfer;
        await createUploads().run("n", hold, given => { transfer = given; return end(); }).catch(() => {});
        assert.equal(transfer.signal.aborted, true);
        transfer.moved(1, 2);
    }
});

test("only other requests keep the short time limit", async t => {
    const limits = [], sent = [];
    t.mock.method(AbortSignal, "timeout", ms => { limits.push(ms); return new AbortController().signal; });
    t.mock.method(https, "request", options => {
        sent.push(options);
        return Object.assign(new EventEmitter(), { end() {}, write() {} });
    });
    const route = createMemberRoute("https://signin.example", {});
    const { signal } = new AbortController(), upload = new AbortController();
    const request = { method: "POST", path: "/v1/x", body: { data: "A" }, signal };
    void route.request("https://host.example", { ...request, upload: { signal: upload.signal, moved() {} } });
    assert.deepEqual(limits, []);
    upload.abort();
    assert.equal(sent[0].signal.aborted, true);
    void route.request("https://host.example", request);
    assert.deepEqual(limits, [5_000]);
});

test("stopping keeps the message and its files, and a repeat uses the same request", async () => {
    const files = ["one", "two"].map(nonce => ({ file: new File(["hello"], nonce + ".txt"), nonce }));
    const receipts = new WeakMap(), sent = [];
    let draft = { text: "Hello", attachments: files }, stop = true;
    const update = change => { draft = typeof change === "function" ? change(draft) : change; };
    const send = async (_draft, nonce) => {
        const ids = await uploadDraftAttachments(files, receipts, () => true, async (entry, check) => {
            // Between two files nothing is on its way that could be stopped.
            if (stop && entry === files[1]) stopUploads(files);
            check();
            sent.push(entry.nonce);
            return "id-" + entry.nonce;
        });
        sent.push([nonce, ids]);
    };
    assert.equal(await deliverDraft(draft, update, send), false);
    assert.deepEqual([draft.text, draft.attachments, draft.unsent, sent], ["Hello", files, "stopped", ["one"]]);
    const { failedNonce } = draft;
    stop = false;
    assert.equal(await deliverDraft(draft, update, send), true);
    assert.deepEqual(sent, ["one", "two", [failedNonce, ["id-one", "id-two"]]]);

    // An upload that fails, and one whose channel was left, come before the post too.
    let open = true;
    const failing = leave => () => uploadDraftAttachments([{ ...files[0] }], receipts, () => open, async () => {
        open = !leave;
        throw new Error("Error invoking remote method 'x': Error: Unexpected HTTP status 503");
    });
    draft = { text: "Hello" };
    await deliverDraft(draft, update, failing(false));
    assert.equal(draft.unsent, "failed");
    await deliverDraft(draft, update, failing(true));
    assert.equal(draft.unsent, "left");
    await deliverDraft(draft, update, async () => { throw new Error("Member request failed"); });
    assert.equal(draft.unsent, undefined, "nobody knows whether this one was sent");
    open = true;
    await deliverDraft(draft, update, failing(false));
    assert.equal(draft.unsent, undefined, "nor what became of the try before this one");
});

test("a stop while a file is read, or after the last one, sends no message", async () => {
    for (const late of [false, true]) {
        const ui = createRuntime(), calls = [], files = [{ file: new File(["hello"], "one.txt"), nonce: "one" }];
        let history;
        if (!late) files[0].file.arrayBuffer = async () => { stopUploads(files); return new ArrayBuffer(5); };
        const { useHistory } = ui.load("history.ts", "useHistory", {
            api: { history: async () => ({ messages: [], authors: [], nextCursor: null }) },
            attachmentApi: {
                async attachmentUpload() { calls.push("upload"); stopUploads(files); return { id: "att-" + "a".repeat(64) }; },
                async send() { calls.push("post"); }
            }
        });
        const room = { address: "host.test", server: { id: "retro", origin: "https://host.test", members: [] }, revoked() {},
            channel: { id: "general", name: "general", type: "text" }, session: { visit: "visit", memberId: "m", check() {}, disconnect() {} },
            refreshDirectory: { current() {} }, attachmentReceipts: new WeakMap(), beginDelete() {} };
        ui.render(function Probe() { history = useHistory(room); return null; }, {});
        await ui.settle();
        await assert.rejects(history.send({ text: "Hello", attachments: files }, "n"), { message: "Upload stopped" });
        assert.deepEqual(calls, late ? ["upload"] : []);
    }
});

test("the composer shows the file, how far it is, and a way to stop", async () => {
    let tick, every, cleared, next = { nonce: "one", sent: 999, total: 1000 };
    const calls = [], said = [], ui = createRuntime({ globals: {
        setInterval: (run, ms) => { tick = run; every = ms; return 7; }, clearInterval(timer) { cleared = timer; }
    } });
    const files = ["one", "two"].map(nonce => ({ file: new File(["hello"], nonce + ".txt"), nonce }));
    const done = new WeakMap([[files[0], "att"]]);
    const { UploadStatus } = ui.load("UploadStatus.tsx", "UploadStatus", {
        attachmentApi: {
            attachmentProgress: async (...args) => { calls.push(args); return next; },
            stopAttachmentUploads: async (...args) => { calls.push(["stop", ...args]); }
        }
    });
    const show = () => ui.render(UploadStatus, { files, done, visit: "visit", say: text => said.push(text) });
    show();
    assert.match(ui.text(), /Stop uploadUploading two\.txt \(2 of 2\)0%/);
    assert.equal(every, 500);
    await tick();
    await ui.settle();
    assert.match(ui.text(), / \(2 of 2\)0%/, "the progress of another file");
    next = { nonce: "two", sent: 456, total: 1000 };
    await tick();
    await ui.settle();
    assert.match(ui.text(), /45%/);
    assert.equal(ui.find("Upload of two.txt").props.value, 45);
    assert.deepEqual(Array.from(calls[0][1]), ["one", "two"]);
    // A stop also counts when nothing is on its way that the native part could stop.
    const read = Promise.withResolvers();
    const uploading = uploadDraftAttachments(files, new WeakMap(), () => true, () => read.promise);
    ui.button("Stop upload").props.onClick();
    assert.equal(calls.at(-1)[0], "stop");
    read.resolve("att");
    await assert.rejects(uploading, { message: "Upload stopped" });

    // A small file is over before anybody asks for its progress.
    next = null;
    await tick();
    await ui.settle();
    done.set(files[1], "att");
    await tick();
    await ui.settle();
    assert.equal(ui.text(), "Sending…");
    assert.equal(ui.button("Stop upload"), undefined, "the message is on its way");
    assert.deepEqual(said, ["Uploading two.txt (2 of 2)", "Sending…"]);
    ui.render(() => null, {});
    assert.equal(cleared, 7);
});

test("the composer tells an unsent message from an unclear one", () => {
    const ui = createRuntime();
    const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}) });
    const channel = { id: "general", name: "general", type: "text", canSend: true };
    const server = { id: "retro", origin: "https://host.test", name: "Retro", canSend: true, members: [] };
    const show = draft => ui.render(Composer, { room: { channel, server }, people: [], update() {}, send() {}, sent() {}, draft: { text: "Hello", plain: true, failedNonce: "n", ...draft } });
    show({ unsent: "stopped" });
    assert.match(ui.text(), /This message wasn’t sent\. It was kept with its files\./);
    show({ unsent: "left" });
    assert.match(ui.text(), /wasn’t sent, because you left the channel/);
    show({ unsent: "failed" });
    assert.match(ui.text(), /A file couldn’t be uploaded, so this message wasn’t sent/);
    show({});
    assert.match(ui.text(), /Couldn’t confirm delivery/);
});

test("the composer shows an upload from its start to its end, and says each step", async () => {
    const ui = createRuntime(), files = [{ file: new File(["hello"], "one.txt"), nonce: "one" }], posted = Promise.withResolvers();
    const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}), attachmentApi: { attachmentProgress: async () => null } });
    const channel = { id: "general", name: "general", type: "text", canSend: true };
    const server = { id: "retro", origin: "https://host.test", name: "Retro", canSend: true, members: [], messageAttachments: true };
    const room = { channel, server, session: { visit: "visit", memberId: "m" }, attachmentReceipts: new WeakMap() };
    let draft = { text: "Hello", plain: true, attachments: files };
    const show = () => ui.render(Composer, { room, people: [], send: () => posted.promise, sent() {}, draft,
        update(change) { draft = typeof change === "function" ? change(draft) : change; } });
    const said = () => ui.text(ui.all(({ props }) => props.className?.includes("ic-upload-news"))[0]);
    show();
    assert.equal(ui.button("Stop upload"), undefined);
    assert.equal(said(), "");
    ui.button("Send with attachments").props.onClick();
    show();
    await ui.settle();
    assert.ok(ui.button("Stop upload"));
    assert.equal(said(), "Uploading one.txt");
    const [composer] = ui.all(({ props }) => props.className === "ic-composer");
    assert.equal(composer.props["aria-busy"], false, "a busy part may stay silent");
    room.attachmentReceipts.set(files[0], "att");
    show();
    await ui.settle();
    assert.equal(ui.button("Stop upload"), undefined);
    assert.equal(said(), "Sending…");
    posted.resolve();
    await ui.settle();
    show();
    await ui.settle();
    assert.equal(said(), "Message sent.");
    assert.doesNotMatch(ui.text(), /Sending…|Uploading/);

    // Text alone needs no such line.
    draft = { text: "Hello", plain: true, sending: { nonce: "n" } };
    show();
    assert.doesNotMatch(ui.text(), /Sending…|Uploading/);
});
