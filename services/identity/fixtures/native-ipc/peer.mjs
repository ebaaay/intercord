import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { frames } from "./frames.mjs";

const directory = fileURLToPath(new URL(".", import.meta.url));
const helper = fileURLToPath(new URL("./child.mjs", import.meta.url));
const framing = fileURLToPath(new URL("./frames.mjs", import.meta.url));
const ids = new WeakMap();

// The harness starts one fixed child per synthetic desktop approval. The pipe,
// not an ID or identity supplied in a message, selects the native owner.
export async function openPeer(t, native, side) {
    if (!process.permission?.has("child") || !["left", "right"].includes(side))
        throw new Error("Use the opt-in private pipe test command");
    const child = spawn(process.execPath, [
        "--permission", "--no-addons", "--allow-fs-read=" + helper, "--allow-fs-read=" + framing,
        helper, "--paired-fixture"
    ], { cwd: directory, shell: false, windowsHide: true, env: {}, stdio: ["pipe", "ignore", "ignore", "pipe"] });
    const owner = {};
    const output = child.stdio[3];
    const input = frames(output);
    let requestId, ended = false, busy = false;

    function retire() {
        if (ended) return;
        ended = true;
        if (requestId) native.cancel(owner, requestId);
    }
    function stop() {
        retire();
        if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill();
    }
    const closed = new Promise(resolve => child.once("close", code => {
        retire();
        resolve(code);
    }));
    child.once("exit", retire);
    output.once("end", retire);
    for (const stream of [child, child.stdin, output]) stream.on("error", stop);
    t.after(async () => {
        stop();
        await closed;
    });

    async function transact(run) {
        if (ended || busy) throw new Error("Unavailable peer");
        busy = true;
        const timer = setTimeout(stop, 5000);
        try {
            return await run();
        } catch {
            stop();
            throw new Error("Private fixture exchange failed");
        } finally {
            clearTimeout(timer);
            busy = false;
        }
    }

    async function exchange(message, pattern) {
        if (ended) throw new Error("Closed");
        child.stdin.write(message + "\n");
        const { value, done } = await input.next();
        const match = !done && !ended && pattern.exec(value);
        if (!match) throw new Error("Unexpected reply");
        return match;
    }

    const handle = await transact(async () => {
        const [, challenge] = await exchange("begin " + side, /^approve ([\w-]{43})$/);
        const request = native.approve(owner, challenge);
        requestId = request.requestId;
        const [, value] = await exchange("bound " + requestId + " " + request.pairingHandle, /^pair ([\w-]{43})$/);
        if (value !== request.pairingHandle) throw new Error("Pair mismatch");
        return value;
    });

    function redeem(command) {
        return transact(async () => {
            const [, id, proof] = await exchange(command, /^redeem ([\w-]{43}) ([\w-]{43})$/);
            const result = await native.redeem(owner, id, proof);
            if (result && (id !== requestId || result.destination.origin !== native.destination.origin ||
                result.destination.communityId !== native.destination.communityId || !["202", "303"].includes(result.subject)))
                throw new Error("Unexpected result");
            const [status] = await exchange("result " + (result?.subject ?? "empty"), /^(matched|empty)$/);
            return status;
        });
    }

    const peer = {
        pid: child.pid, handle,
        claim: other => redeem(other ? "cross " + ids.get(other) : "claim"),
        wrongProof: () => redeem("wrong"),
        cancel: () => transact(async () => {
            const [, id] = await exchange("cancel", /^cancel ([\w-]{43})$/);
            if (id !== requestId) throw new Error("Unexpected cancellation");
            native.cancel(owner, id);
        }),
        eof: () => transact(async () => {
            child.stdin.write("eof\n");
            const { done } = await input.next();
            if (!done || !ended || child.exitCode !== null) throw new Error("Expected EOF from a live child");
            child.stdin.end();
            if (await closed !== 0) throw new Error("Unexpected exit");
        }),
        exit: () => transact(async () => {
            child.kill();
            await closed;
        })
    };
    ids.set(peer, requestId);
    return peer;
}
