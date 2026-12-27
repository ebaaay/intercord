import { createChat, ForbiddenResponse } from "./chat";

// The web extension cannot inspect the DNS result used by a browser socket.
// Only contact a single operator deliberately configured by the builder.
export function createWebClient(webHost: string) {
    return createChat(() => {
        const signal = AbortSignal.timeout(5000);
        return {
            canSend: false,
            async request(host, path, limit, post) {
                if (!webHost || host !== webHost || post) throw new Error("Unsupported web operator");
                const response = await fetch("https://" + host + path, {
                    signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store"
                });
                if (response.status === 403) throw new ForbiddenResponse("Community unavailable");
                if (response.status !== 200 || !response.body) throw new Error("Community unavailable");
                const reader = response.body.getReader();
                const decoder = new TextDecoder("utf-8", { fatal: true });
                let body = "";
                let size = 0;
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        size += value.byteLength;
                        if (size > limit) throw new Error("Oversized response");
                        body += decoder.decode(value, { stream: true });
                    }
                    return JSON.parse(body + decoder.decode());
                } finally {
                    await reader.cancel();
                }
            }
        };
    });
}
