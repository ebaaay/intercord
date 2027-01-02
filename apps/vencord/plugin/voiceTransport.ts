// The signaling socket of a voice call, in the main process only. The path and the
// bearer come from the member session, see docs/voice-chat.md, "The connection".
import type { LookupFunction } from "node:net";
import WebSocket from "ws";

import type { Removal } from "./chat";
import { refusedResponse } from "./hostTransport";
import type { VoiceSocket, VoiceSocketHandlers } from "./voiceBridge";
import { MAX_VOICE_SIGNAL_BYTES } from "./voiceSignal";

const HANDSHAKE_MS = 5000;
const PING_MS = 10_000;
const SILENCE_MS = 15_000;
const CLOSE_MS = 2000;
/** For the few bytes that say why a sign-in is over. */
const REASON_MS = 1000;
/** Text that the host has not taken yet. A call needs a few KB. */
const MAX_UNSENT = 1024 * 1024;

type Route = { headers: Record<string, string>; } & ({ lookup: LookupFunction; } | { ca: string; servername: string; });

// The page gets the text as it came, so an escaped bearer counts as well.
function repeats(text: string, bearer: string) {
    return text.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16))).includes(bearer);
}

/** Pings find a dead connection within 15 seconds, long before TCP does. */
export function voiceSocket(url: string, route: Route, signal: AbortSignal, handlers: VoiceSocketHandlers): VoiceSocket {
    const bearer = route.headers.Authorization?.replace(/^Bearer /, "");
    if (!bearer) throw new Error("No member session");
    const socket = new WebSocket(url, {
        ...route, agent: false, followRedirects: false, handshakeTimeout: HANDSHAKE_MS,
        maxPayload: MAX_VOICE_SIGNAL_BYTES, perMessageDeflate: false, rejectUnauthorized: true
    });
    let over = false;
    let silence: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    // What the page sent before the upgrade was done.
    let early: string[] = [];
    let earlyBytes = 0;
    function end(status?: number, removal?: Removal) {
        if (over) return;
        over = true;
        early = [];
        clearTimeout(silence);
        clearInterval(ping);
        signal.removeEventListener("abort", abort);
        handlers.close(status, removal);
    }
    function abort() {
        socket.terminate();
        end();
    }
    function heard() {
        clearTimeout(silence);
        if (!over) silence = setTimeout(abort, SILENCE_MS);
    }
    if (signal.aborted) queueMicrotask(abort);
    else signal.addEventListener("abort", abort, { once: true });
    socket.on("open", () => {
        if (over) return;
        heard();
        for (const text of early.splice(0)) socket.send(text);
        ping = setInterval(() => socket.ping(), PING_MS);
    });
    for (const event of ["ping", "pong"]) socket.on(event, heard);
    socket.on("message", (data, binary) => {
        if (over) return;
        heard();
        const text = binary ? undefined : data.toString();
        // A host might echo what the client sent. The page must never see the bearer.
        if (text === undefined || repeats(text, bearer)) abort();
        else handlers.message(text);
    });
    socket.on("close", () => end());
    socket.on("error", () => end());
    socket.on("unexpected-response", (_request, response) => {
        const { statusCode } = response;
        if (statusCode !== 401) {
            response.destroy();
            return end(statusCode);
        }
        // Whether the member was kicked or banned, as after any other request. The
        // status counts even if the rest never comes.
        function refused(removal?: Removal) {
            clearTimeout(rest);
            response.destroy();
            end(401, removal);
        }
        const rest = setTimeout(refused, REASON_MS);
        void refusedResponse(response).then(({ removal }) => refused(removal));
    });
    return {
        // A host that stops reading must not fill the memory of the app.
        send(text) {
            if (over) return;
            const waiting = socket.readyState === WebSocket.CONNECTING;
            const size = Buffer.byteLength(text);
            if (size + (waiting ? earlyBytes : socket.bufferedAmount) > MAX_UNSENT) return abort();
            if (waiting) {
                early.push(text);
                earlyBytes += size;
            } else if (socket.readyState === WebSocket.OPEN) socket.send(text);
        },
        close() {
            end();
            if (socket.readyState !== WebSocket.OPEN) return socket.terminate();
            socket.close(1000);
            setTimeout(() => socket.terminate(), CLOSE_MS).unref();
        }
    };
}
