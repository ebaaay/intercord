import type { PluginNative } from "@utils/types";

import { createChat } from "./chat";
import { webHost } from "./webHost";

// The web extension cannot inspect the DNS result used by a browser socket.
// Only contact a single operator deliberately configured by the builder.
const browser = createChat(() => {
    const signal = AbortSignal.timeout(5000);
    return {
        canSend: false,
        async request(host, path, limit, post) {
            if (!webHost || host !== webHost || post) throw new Error("Unsupported web operator");
            const response = await fetch("https://" + host + path, {
                signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store"
            });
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

type Desktop = PluginNative<typeof import("./native")>;
const desktop = VencordNative.pluginHelpers?.Intercord as Desktop | undefined;
export const api = desktop?.community ? desktop : browser;
export const configured = !!desktop?.community || !!webHost;

// Browser WebSockets can attach ambient cookies. Keep the browser on
// credential-free fetch until it has a suitably isolated transport.
export const live = desktop?.watch ? desktop : undefined;
