import { createHash, randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setImmediate as turn } from "node:timers/promises";

const lifetimeMs = 120_000;
const used = new WeakSet();

function opaque(value) {
    return typeof value === "string" && value.length === 43 && Buffer.from(value, "base64url").toString("base64url") === value;
}

// One trusted, private control channel for one pinned staging check. Never
// bind this to an HTTP request, browser, terminal, or the offline helper.
export async function runStageController({ native, destination, now, signal, input, output } = {}) {
    if (!(input instanceof Readable) || !(output instanceof Writable) || input === output ||
        used.has(input) || used.has(output) || !input.readable || !output.writable || input.isTTY || output.isTTY ||
        input.readableObjectMode || input.readableEncoding || output.writableObjectMode ||
        !(signal instanceof AbortSignal) || typeof now !== "function" ||
        typeof native?.approve !== "function" || typeof native.cancel !== "function" || typeof native.redeem !== "function")
        throw new Error("Invalid stage control channel");

    const { origin, communityId } = destination ?? {};
    const matches = target => typeof origin === "string" && typeof communityId === "string" &&
        origin === target?.origin && communityId === target.communityId;
    used.add(input);
    used.add(output);
    const owner = Object.freeze({});
    const result = Promise.withResolvers(), disconnected = Promise.withResolvers();
    let phase = "approve", last = 0, deadline = Infinity, writing = false;
    let timer, requestId, verifier;

    function live() {
        const ms = now();
        if (!Number.isFinite(ms) || ms < last || ms >= deadline || ms > Number.MAX_SAFE_INTEGER - lifetimeMs) return false;
        last = ms;
        return matches(destination) && matches(native.destination) && input.readable && output.writable &&
            !signal.aborted && phase !== "closed";
    }

    function stop(pass) {
        if (phase === "closed") return;
        phase = "closed";
        clearTimeout(timer);
        try {
            if (requestId !== undefined) native.cancel(owner, requestId);
        } catch {
            pass = false;
        }
        requestId = verifier = undefined;
        result.resolve(pass);
    }

    const deny = () => stop(false);
    function disconnect() {
        deny();
        disconnected.resolve(false);
    }

    function approve() {
        phase = "sending";
        deadline = last + lifetimeMs;
        timer = setTimeout(deny, lifetimeMs);
        verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const grant = native.approve(owner, challenge);
        if (!grant) return deny();
        // A synchronous reset inside approve may precede receipt assignment.
        if (phase !== "sending") return native.cancel(owner, grant.requestId);
        requestId = grant.requestId;
        const handle = grant.pairingHandle;
        if (!opaque(requestId) || !opaque(handle) || [requestId, verifier, challenge].includes(handle) || !live()) return deny();
        writing = true;
        output.write(Buffer.from(handle, "ascii"), error => {
            writing = false;
            if (error) return deny();
            if (phase === "sending") phase = "check";
        });
    }

    function validResult(value) {
        const id = value?.subject;
        return matches(value?.destination) && typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) &&
            BigInt(id) < 1n << 64n;
    }

    async function check() {
        phase = "checking";
        try {
            // An early check and a rejected check are indistinguishable.
            // Both are terminal: never poll or grant a second attempt.
            if (!validResult(await native.redeem(owner, requestId, verifier))) return deny();
            // Stream EOF can be queued behind this promise. Drain the turn
            // before the last clock and channel checks, not after writing.
            await turn();
            if (phase === "checking") stop(live());
        } catch {
            deny();
        }
    }

    function receive(bytes) {
        try {
            if (!Buffer.isBuffer(bytes) || bytes.length !== 1 || !live()) return deny();
            if (bytes[0] === 1 && phase === "approve") return approve();
            if (bytes[0] === 2 && phase === "check") return check();
            deny();
        } catch {
            deny();
        }
    }

    const delivered = finished(output, { readable: false, cleanup: true }).then(() => {
        deny();
        return true;
    }, () => { deny(); return false; });
    finished(input, { writable: false, cleanup: true }).then(disconnect, disconnect);
    signal.addEventListener("abort", disconnect, { once: true });
    if (signal.aborted) disconnect();
    else input.on("data", receive);

    try {
        const success = await result.promise && !signal.aborted && input.readable;
        // Don't queue a status behind a stalled handle. Missing or incomplete
        // output is failure, even if native redemption just succeeded.
        if (writing || !output.writable) return false;
        timer = setTimeout(disconnect, 1000);
        output.end(Buffer.of(success ? 1 : 0));
        return await Promise.race([delivered, disconnected.promise]) && success;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", disconnect);
        input.off("data", receive);
        input.destroy();
        output.destroy();
    }
}
