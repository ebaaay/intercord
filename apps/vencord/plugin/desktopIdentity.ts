import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { opaque, parseProof } from "./identityWire";
import { record } from "./validation";

type Post = (path: string, body: Record<string, string>, signal: AbortSignal) => Promise<unknown>;
type Pair = (handle: string, signal: AbortSignal) => Promise<void>;
type Destination = { origin: string; id: string; issuer?: string; };

// Neither the local account nor a renderer-selected issuer crosses this boundary.
// A trusted, separate browser receives only the one-use pairing handle, not
// the verifier, the operator proof or the host's credential.
export async function identify({ origin, id, issuer }: Destination, post: Post, pair: Pair, cancelled: AbortSignal) {
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(120_000)]);
    const deadline = Date.now() + 120_000;
    const check = () => {
        signal.throwIfAborted();
        if (Date.now() >= deadline) throw new Error("Expired sign-in");
    };
    check();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    // Both admission methods need join intent for an inactive offer. Resume alone never joins.
    const begin = await post("/v1/native/attempts", {
        origin, community_id: id, challenge, intent: "join"
    }, signal);
    if (!record(begin) || Object.keys(begin).length !== 2) throw new Error("Invalid pairing");
    const requestId = opaque(begin.request_id, 32);
    const pairingHandle = opaque(begin.pairing_handle, 32);
    if (requestId === pairingHandle) throw new Error("Invalid pairing");
    const proofOfPossession = { request_id: requestId, verifier };
    try {
        check();
        // Closing the visit must retire the issuer attempt even if the
        // operating system has not finished dismissing the pairing dialog.
        const closed = new AbortController();
        try {
            await Promise.race([once(signal, "abort", { signal: closed.signal }), pair(pairingHandle, signal)]);
        } finally {
            closed.abort();
        }
        while (true) {
            check();
            const result = await post("/v1/native/redeem", proofOfPossession, signal);
            check();
            if (record(result) && Object.keys(result).length === 1 && result.state === "pending") {
                await delay(1000, undefined, { signal });
                continue;
            }
            if (!record(result) || Object.keys(result).length !== 4 || result.origin !== origin ||
                result.community_id !== id || typeof result.member_id !== "string" ||
                !result.member_id.startsWith("m_") || typeof result.proof !== "string") {
                throw new Error("Invalid handoff");
            }
            opaque(result.member_id.slice(2), 32);
            const parsed = parseProof(result.proof, result.member_id, { origin, id, issuer });
            return { memberId: result.member_id, proof: result.proof, ...parsed };
        }
    } catch {
        // Cancellation is best effort; no proof can be installed afterwards.
        void post("/v1/native/cancel", proofOfPossession, AbortSignal.timeout(5000)).catch(() => {});
        throw new Error("Sign-in ended");
    }
}
