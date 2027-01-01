// One real Chromium in one test network. It is driven over pipes, so no control traffic crosses the networks.
/* global window */
import { openSync, readFileSync } from "node:fs";
import { spawnIn, kill } from "./net.mjs";
import { deadline, until } from "./util.mjs";
import { installProbe } from "./probe.mjs";

// The page's side of the signaling connections. It behaves like a small WebSocket: the page opens a connection when it
// wants one and is told when it closes. The returned object is for the harness only.
function installWire() {
    const wires = new Map();
    let count = 0;
    const tell = message => window.voiceWireCall(JSON.stringify(message));
    window.voiceWire = {
        open() {
            const id = count += 1;
            const wire = {
                onmessage: null,
                onclose: null,
                send(text) { if (wires.has(id)) tell({ id, send: text }); },
                close() { if (wires.delete(id)) tell({ id, close: true }); }
            };
            wires.set(id, wire);
            tell({ id, open: true });
            return wire;
        }
    };
    return {
        deliver(id, text) { wires.get(id)?.onmessage?.(text); },
        closed(id) {
            const wire = wires.get(id);
            wires.delete(id);
            wire?.onclose?.();
        }
    };
}

export class Browser {
    #next = 0;
    #pending = new Map();
    #session;
    #wires = new Map();
    #latest = null;
    #host;

    // connect({ send, closed }) opens one signaling connection and returns { receive, close }.
    constructor({ network, chrome, work, sound, connect }) {
        this.network = network;
        this.connect = connect;
        // What the page sent on its latest connection.
        this.frames = [];
        this.process = spawnIn(network, chrome, [
            "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions",
            "--no-first-run", "--disable-background-networking", "--disable-component-update", "--disable-sync",
            `--user-data-dir=${work}/profile-${network}`, "--remote-debugging-pipe",
            "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${sound}`, "--autoplay-policy=no-user-gesture-required",
            `file://${work}/page.html`
        ], { stdio: ["ignore", "ignore", openSync(`${work}/chrome-${network}.log`, "w"), "pipe", "pipe"] });
        this.process.on("exit", (code, signal) => {
            let said = "";
            try { said = readFileSync(`${work}/chrome-${network}.log`, "utf8").trim().split("\n").slice(-5).join(" | "); } catch { /* It never started. */ }
            for (const { reject } of this.#pending.values()) reject(new Error(`browser ${network} exited with ${signal ?? code}: ${said || "it said nothing"}`));
            this.#pending.clear();
        });
        this.process.stdio[3].on("error", () => {});
        const chunks = [];
        this.process.stdio[4].on("data", chunk => {
            let start = 0;
            for (let end; (end = chunk.indexOf(0, start)) >= 0; start = end + 1) {
                chunks.push(chunk.subarray(start, end));
                this.#receive(JSON.parse(Buffer.concat(chunks.splice(0)).toString("utf8")));
            }
            chunks.push(chunk.subarray(start));
        });
    }

    #receive(message) {
        if (message.method === "Runtime.bindingCalled" && message.params.name === "voiceWireCall") {
            this.#wireCall(JSON.parse(message.params.payload));
            return;
        }
        const waiter = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result);
    }

    #wireCall({ id, open, send, close }) {
        if (open) {
            const wire = { held: null, ended: false, drop: () => { tell("closed"); wire.ended = true; } };
            // Frames and closes travel as data. They never become part of the code that runs in the page.
            const tell = (method, ...values) => {
                if (wire.ended) return;
                if (wire.held) return wire.held.push([method, ...values]);
                this.#send("Runtime.callFunctionOn", {
                    functionDeclaration: `function (...values) { this.${method}(...values); }`,
                    objectId: this.#host, arguments: [id, ...values].map(value => ({ value }))
                }).catch(() => {});
            };
            wire.tell = tell;
            this.frames = [];
            this.#latest = wire;
            this.#wires.set(id, wire);
            wire.connection = this.connect({ send: text => tell("deliver", text), closed: wire.drop });
        }
        const wire = this.#wires.get(id);
        if (send !== undefined) {
            if (wire === this.#latest) this.frames.push(send);
            wire.connection.receive(send);
        }
        if (close) {
            wire.ended = true;
            this.#wires.delete(id);
            wire.connection.close();
        }
    }

    // The page's current connection breaks, and both ends notice.
    cut() {
        this.#latest.connection.close();
        this.#latest.drop();
    }

    // From now on the page learns nothing on its current connection, not even that it closed.
    hold() { if (this.#latest) this.#latest.held ??= []; }

    // The page learns everything at once that it missed.
    release() {
        const wire = this.#latest;
        const missed = wire?.held ?? [];
        if (wire) wire.held = null;
        for (const call of missed) wire.tell(...call);
    }

    #send(method, params = {}) {
        const id = this.#next += 1;
        return deadline(`browser ${this.network}: ${method}`, 20_000, new Promise((resolve, reject) => {
            this.#pending.set(id, { resolve, reject });
            this.process.stdio[3].write(JSON.stringify({ id, method, params, sessionId: this.#session }) + "\0");
        }));
    }

    async open(voiceCode) {
        let target;
        await until("the page", 15_000, async () => {
            const { targetInfos } = await this.#send("Target.getTargets");
            target = targetInfos.find(info => info.type === "page" && info.url.startsWith("file:"));
            return Boolean(target);
        });
        this.#session = (await this.#send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
        await until("the page to load", 10_000, () => this.run("return document.readyState === 'complete' && Boolean(navigator.mediaDevices)"));
        await this.#send("Runtime.enable");
        await this.#send("Runtime.addBinding", { name: "voiceWireCall" });
        await this.run(`(${installProbe})();`);
        this.#host = (await this.#send("Runtime.evaluate", { expression: `(${installWire})()` })).result.objectId;
        await this.run(voiceCode);
        if (await this.run("return ['join', 'setMuted', 'setDeafened', 'leave', 'state'].some(name => typeof window.voiceClient?.[name] !== 'function')")) {
            throw new Error("the page part did not define voiceClient.join, setMuted, setDeafened, leave and state");
        }
    }

    async run(body) {
        const { result, exceptionDetails } = await this.#send("Runtime.evaluate", {
            expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
    }

    close() { return kill(this.process); }
}
