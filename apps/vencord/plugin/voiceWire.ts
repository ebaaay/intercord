// The signaling of the main process for the page: one key for a call and one for
// each camera or screen of it. Uses only browser APIs, as voiceCall.ts.
import type { Removal } from "./chat";
import type { VoiceNews } from "./voiceBridge";
import type { VoiceWire, VoiceWireHandlers } from "./voiceEngineTypes";

/** The calls of native.ts that are the same for both. Vencord passes them on in the order they are made. */
export interface WireNative {
    voiceConnect(key: string): Promise<void>;
    voiceNext(key: string): Promise<VoiceNews>;
    voiceSend(key: string, text: string): Promise<void>;
    voiceDisconnect(key: string): Promise<void>;
    voiceStop(key: string): Promise<void>;
}

/** `over` runs when the main process has ended it for good, for example with its view. */
export function createWires(native: WireNative, over: () => void, removed: (why: Removal) => void = () => {}) {
    let key: string | undefined;
    // One line for everything, so a late close can never hit the next socket.
    let line: Promise<unknown> = Promise.resolve();
    function inLine<T>(run: () => Promise<T>) {
        const result = line.then(run);
        line = result.catch(() => {});
        return result;
    }

    return {
        /** False if it was stopped meanwhile. Throws if the main process refuses. */
        async start<T>(mine: string, ask: () => Promise<T>) {
            key = mine;
            const answer = await inLine(ask).catch(error => {
                if (key === mine) throw error;
            });
            return key === mine && { answer: answer as T };
        },
        stop() {
            const old = key;
            key = undefined;
            if (old) inLine(() => native.voiceStop(old)).catch(() => {});
        },
        running: () => !!key,
        connect(handlers: VoiceWireHandlers): VoiceWire {
            const mine = key;
            let open = true;
            function end(status?: number) {
                if (!open) return;
                open = false;
                handlers.close(status);
            }
            if (!mine) throw new Error("No voice call");
            inLine(() => native.voiceConnect(mine)).then(async () => {
                while (open) {
                    const { frames, closed, status, removal, over: ended } = await native.voiceNext(mine);
                    for (const frame of frames) if (open) handlers.message(frame);
                    if (open && ended) return over();
                    if (open && closed && removal) removed(removal);
                    if (closed) end(status);
                }
            }).catch(() => end());
            return {
                send(text) { inLine(() => native.voiceSend(mine, text)).catch(() => end()); },
                close() {
                    if (!open) return;
                    open = false;
                    inLine(() => native.voiceDisconnect(mine)).catch(() => {});
                }
            };
        }
    };
}
