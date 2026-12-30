import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

import { ForbiddenResponse, UnavailableResponse } from "./chat";
import { opaque, parseProof, parseStatement } from "./identityWire";
import { SignInFailure } from "./signInFailure";
import { record } from "./validation";

// `profile` is the value of the `Intercord-Profile` header, if one is sent.
type Post = (path: string, body: Record<string, string>, signal: AbortSignal, profile?: string) => Promise<unknown>;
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
        // The timer stands still while the computer sleeps. The clock does not.
        if (Date.now() >= deadline) throw new SignInFailure("timeout");
    };
    check();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    // Both admission methods need join intent for an inactive offer. Resume alone never joins.
    const begin = await post("/v1/native/attempts", {
        origin, community_id: id, challenge, intent: "join"
        // Ask for the name and picture. An older service ignores this.
    }, signal, "1").catch(error => {
        if (error instanceof UnavailableResponse) throw new SignInFailure("unreachable");
        throw error instanceof ForbiddenResponse ? new SignInFailure("unlisted") : error;
    });
    if (!record(begin) || Object.keys(begin).length !== 2) throw new Error("Invalid pairing");
    const requestId = opaque(begin.request_id, 32);
    const pairingHandle = opaque(begin.pairing_handle, 32);
    if (requestId === pairingHandle) throw new Error("Invalid pairing");
    const proofOfPossession = { request_id: requestId, verifier };
    // Whether the last question to the service went unanswered.
    let silent = false;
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
            // The person may still be approving in the browser, so a failed
            // question is asked again. A refusal is final.
            const result = await post("/v1/native/redeem", proofOfPossession, signal).catch(error => {
                if (!(error instanceof UnavailableResponse)) throw error;
                return undefined;
            });
            check();
            silent = result === undefined;
            if (silent) {
                await delay(2000, undefined, { signal });
                continue;
            }
            if (record(result) && Object.keys(result).length === 1 && result.state === "pending") {
                await delay(1000, undefined, { signal });
                continue;
            }
            if (!record(result) || Object.keys(result).length !== ("profile" in result ? 5 : 4) || result.origin !== origin ||
                result.community_id !== id || typeof result.member_id !== "string" ||
                !result.member_id.startsWith("m_") || typeof result.proof !== "string") {
                throw new Error("Invalid handoff");
            }
            opaque(result.member_id.slice(2), 32);
            const parsed = parseProof(result.proof, result.member_id, { origin, id, issuer });
            const shares = parseStatement(result.profile, result.proof);
            return {
                memberId: result.member_id, proof: result.proof, ...parsed,
                ...shares && { profile: { statement: result.profile as string, shares } }
            };
        }
    } catch (error) {
        // Cancellation is best effort; no proof can be installed afterwards.
        void post("/v1/native/cancel", proofOfPossession, AbortSignal.timeout(5000)).catch(() => {});
        if (signal.aborted && !cancelled.aborted) throw new SignInFailure(silent ? "unreachable" : "timeout");
        if (error instanceof SignInFailure) throw error;
        // After a lost answer the refusal may only mean that the service restarted
        // or already gave its one answer, so don't blame the person's approval.
        throw error instanceof ForbiddenResponse ? new SignInFailure(silent ? "unreachable" : "refused") : new Error("Sign-in ended");
    }
}
