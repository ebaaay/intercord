import { once } from "node:events";
import { createServer } from "node:http";

import { createDiscordCanary } from "../../src/browserLogin.mjs";
import { browserReview, callback, issuer, site } from "./browser.mjs";
import { openPeer } from "./peer.mjs";

// One synthetic owner, not a service. The test hooks control time, shutdown
// and child exit only. No caller chooses a command, destination or transport.
export async function runOfflineCanary({ now = () => performance.now(), shutdown, beforeProfile } = {}) {
    if (!process.permission?.has("child") || shutdown?.aborted) return false;
    const deadline = AbortSignal.timeout(15_000);
    const signal = shutdown ? AbortSignal.any([shutdown, deadline]) : deadline;
    const cleanup = new AsyncDisposableStack();
    let peer, step = 0;

    // Consume the staging broker's requests in memory. Never follow the
    // authorization redirect or delegate an unexpected request to fetch.
    async function synthetic(url, { method, redirect, headers, body }) {
        if (signal.aborted || redirect !== "manual") throw new Error("Stopped");
        let data;
        if (step === 0 && url === issuer + "/api/oauth2/token" && method === "POST" &&
            !headers.authorization && body.size === 5 && body.get("grant_type") === "authorization_code" &&
            body.get("client_id") === "101" && body.get("code") === "left" && body.get("code_verifier") &&
            body.get("redirect_uri") === site + callback) {
            step++;
            data = { access_token: "mock-left", token_type: "Bearer", scope: "identify", expires_in: 300 };
        } else if (step === 1 && url === issuer + "/api/v10/users/@me" && method === "GET" &&
            headers.authorization === "Bearer mock-left") {
            step++;
            await beforeProfile?.(peer.exit);
            data = { id: "202" };
        } else throw new Error("Unexpected request");
        return Object.defineProperty(Response.json(data), "url", { value: url });
    }

    const app = createDiscordCanary({
        mode: "discord-staging", clientId: "101", loginOrigin: site, now, fetch: synthetic,
        destination: { origin: "https://chat.example", communityId: "retro", name: "Retro", domain: "games.example" }
    });
    const server = createServer(app.handler);
    function stop() {
        app.dispose();
        server.closeAllConnections();
    }

    signal.addEventListener("abort", stop, { once: true });
    server.on("error", stop);
    try {
        peer = await openPeer({ after: dispose => cleanup.defer(dispose) }, app.native, "left");
        signal.throwIfAborted();
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { address, port } = server.address();
        if (address !== "127.0.0.1" || signal.aborted) return false;
        const review = await browserReview(port)(peer, "left");
        if (await review.finish() !== "/complete" || step !== 2 || signal.aborted) return false;
        return await peer.claim() === "matched" && await peer.claim() === "empty" && !signal.aborted;
    } catch {
        return false;
    } finally {
        signal.removeEventListener("abort", stop);
        const closed = server[Symbol.asyncDispose]();
        stop();
        await Promise.all([closed, cleanup.disposeAsync()]);
    }
}

// No port, handle, authorization URL, proof, identity or diagnostic on stdio.
if (import.meta.main) {
    if (process.argv.length !== 3 || process.argv[2] !== "--offline" || !process.permission?.has("child")) {
        process.exitCode = 2;
    } else {
        const shutdown = new AbortController();
        const stop = () => shutdown.abort();
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        try {
            if (!await runOfflineCanary({ shutdown: shutdown.signal })) process.exitCode = 1;
        } catch {
            process.exitCode = 1;
        } finally {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
        }
    }
}
