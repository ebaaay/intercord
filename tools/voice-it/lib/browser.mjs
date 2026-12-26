// One real Chromium in one test network. It is driven over pipes, so no control traffic crosses the networks.
import { openSync } from "node:fs";
import { spawnIn, kill } from "./net.mjs";
import { deadline, until } from "./util.mjs";
import { installProbe } from "./probe.mjs";

export class Browser {
    #next = 0;
    #pending = new Map();
    #session;
    #wire = null;
    #voiceWire;

    constructor({ network, chrome, work, sound }) {
        this.network = network;
        this.frames = [];
        this.process = spawnIn(network, chrome, [
            "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions",
            "--no-first-run", "--disable-background-networking", "--disable-component-update", "--disable-sync",
            `--user-data-dir=${work}/profile-${network}`, "--remote-debugging-pipe",
            "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${sound}`, "--autoplay-policy=no-user-gesture-required",
            `file://${work}/page.html`
        ], { stdio: ["ignore", "ignore", openSync(`${work}/chrome-${network}.log`, "w"), "pipe", "pipe"] });
        this.process.on("exit", () => {
            for (const { reject } of this.#pending.values()) reject(new Error(`browser ${network} exited`));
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
        if (message.method === "Runtime.bindingCalled" && message.params.name === "voiceWireSend") {
            this.frames.push(message.params.payload);
            this.#wire?.receive(message.params.payload);
            return;
        }
        const waiter = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result);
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
        await this.#send("Runtime.addBinding", { name: "voiceWireSend" });
        await this.run(`(${installProbe})(); window.voiceWire = { send: text => window.voiceWireSend(text), onmessage: null };`);
        this.#voiceWire = (await this.#send("Runtime.evaluate", { expression: "window.voiceWire" })).result.objectId;
        await this.run(voiceCode);
        if (await this.run("return ['join', 'setMuted', 'leave'].some(name => typeof window.voiceClient?.[name] !== 'function')")) {
            throw new Error("the page part did not define voiceClient.join, setMuted and leave");
        }
    }

    async run(body) {
        const { result, exceptionDetails } = await this.#send("Runtime.evaluate", {
            expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
    }

    // Plug the page into a signaling connection. While held, nothing from the host reaches the page.
    connect(open) {
        this.#wire?.close();
        this.held = false;
        const wire = this.#wire = open(text => {
            if (this.held || this.#wire !== wire) return;
            // The frame travels as data. It never becomes part of the code that runs in the page.
            this.#send("Runtime.callFunctionOn", {
                functionDeclaration: "function (text) { this.onmessage?.(text); }", objectId: this.#voiceWire, arguments: [{ value: text }]
            }).catch(() => {});
        });
    }

    close() { return kill(this.process); }
}
