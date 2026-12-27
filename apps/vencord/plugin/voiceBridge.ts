// Carries voice signaling between the page and the main process, which holds the
// socket and the bearer. Vencord's native helpers only answer requests, so the
// page keeps one open and gets every frame that arrived meanwhile, in order.
// The page decodes the frames. Here only their size and number matter.

export interface VoiceSocket {
    send(text: string): void;
    close(): void;
}

export interface VoiceSocketHandlers {
    message(text: string): void;
    /** `status` is the HTTP status of a refused upgrade. */
    close(status?: number): void;
}

/** `closed` comes with the last frames. After it the bridge is over. */
export interface VoiceNews {
    frames: string[];
    closed?: true;
    status?: number;
}

/** The largest message in docs/voice-chat.md, in UTF-8 bytes. */
export const MAX_VOICE_FRAME = 61_440;
const MAX_WAITING_FRAMES = 256;
const MAX_WAITING_BYTES = 1024 * 1024;
const ANSWER_MS = 5000;
/** A page that stops asking is gone, and so is its call. */
const PAGE_MS = 15_000;

export function createVoiceBridge(connect: (handlers: VoiceSocketHandlers) => VoiceSocket) {
    let frames: string[] = [];
    let bytes = 0;
    let end: Omit<VoiceNews, "frames"> | undefined;
    let waiting: ((news: VoiceNews) => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let socket: VoiceSocket | undefined;

    function answer() {
        if (!waiting) return;
        clearTimeout(timer);
        const resolve = waiting;
        waiting = undefined;
        const news = { frames, ...end };
        frames = [];
        bytes = 0;
        if (!end) timer = setTimeout(() => finish(), PAGE_MS);
        resolve(news);
    }
    function finish(status?: number) {
        if (end) return;
        end = { closed: true, ...status !== undefined && { status } };
        clearTimeout(timer);
        socket?.close();
        answer();
    }

    timer = setTimeout(() => finish(), PAGE_MS);
    try {
        const opened = connect({
            message(text) {
                if (end) return;
                const size = Buffer.byteLength(text);
                if (size > MAX_VOICE_FRAME || frames.length >= MAX_WAITING_FRAMES || bytes + size > MAX_WAITING_BYTES) return finish();
                frames.push(text);
                bytes += size;
                answer();
            },
            close: finish
        });
        if (end) opened.close();
        else socket = opened;
    } catch {
        finish();
    }

    return {
        next(): Promise<VoiceNews> {
            if (waiting) throw new Error("Already waiting for voice signaling");
            return new Promise(resolve => {
                waiting = resolve;
                if (frames.length || end) return answer();
                clearTimeout(timer);
                timer = setTimeout(answer, ANSWER_MS);
            });
        },
        send(text: string) {
            if (typeof text !== "string" || !text || Buffer.byteLength(text) > MAX_VOICE_FRAME) throw new Error("Invalid voice signaling message");
            if (!end) socket?.send(text);
        },
        close: () => finish()
    };
}
