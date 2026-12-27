// Uploads in progress in the native process. One can take minutes on a slow line,
// so it ends when nothing moves any more, not a fixed time after it began.
export const UPLOAD_PAUSE_MS = 20_000;
export const UPLOAD_MAX_MS = 300_000;

export interface UploadProgress {
    nonce: string;
    sent: number;
    total: number;
}

export interface Transfer {
    signal: AbortSignal;
    // Bytes that left for the host, or an answer that is still coming in.
    moved: (sent: number, total: number) => void;
}

export function createUploads() {
    const running = new Map<string, UploadProgress & { stop: () => void; }>();
    return {
        // `hold` waits until the session can last for an upload, and returns what to
        // call after it.
        async run<T>(nonce: string, hold: () => Promise<() => void>, send: (transfer: Transfer) => Promise<T>): Promise<T> {
            if (running.has(nonce)) throw new Error("This file is being uploaded already");
            const controller = new AbortController();
            const abort = () => controller.abort();
            let stopped = false, pause: ReturnType<typeof setTimeout> | undefined, limit: ReturnType<typeof setTimeout> | undefined;
            let release: (() => void) | undefined;
            const entry = { nonce, sent: 0, total: 0, stop() { stopped = true; abort(); } };
            running.set(nonce, entry);
            try {
                release = await hold();
                controller.signal.throwIfAborted();
                pause = setTimeout(abort, UPLOAD_PAUSE_MS);
                limit = setTimeout(abort, UPLOAD_MAX_MS);
                return await send({
                    signal: controller.signal,
                    moved(sent, total) {
                        Object.assign(entry, { sent, total });
                        clearTimeout(pause);
                        if (!controller.signal.aborted) pause = setTimeout(abort, UPLOAD_PAUSE_MS);
                    }
                });
            } catch (error) {
                // Only the text of an error crosses to the page.
                throw stopped ? new Error("Upload stopped", { cause: error }) : error;
            } finally {
                clearTimeout(pause);
                clearTimeout(limit);
                running.delete(nonce);
                // The host may have answered before it had the whole file.
                abort();
                release?.();
            }
        },
        // The first of these files that is on its way.
        progress(nonces: string[]): UploadProgress | null {
            const entry = nonces.map(nonce => running.get(nonce)).find(found => found);
            return entry ? { nonce: entry.nonce, sent: entry.sent, total: entry.total } : null;
        },
        stop(nonces: string[]) {
            for (const nonce of nonces) running.get(nonce)?.stop();
        }
    };
}
