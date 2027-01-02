// The one voice call of this window, for every view that shows or controls it.
// The engine has the microphone and the audio, and the main process the socket.
// Uses only browser APIs, so the voice harness runs the same code.
import type { Removal } from "./chat";
import type { VoiceNews } from "./voiceBridge";
import { createVoiceEngine } from "./voiceEngine.ts";
import type { VoiceDevices, VoiceEnd, VoiceSnapshot, VoiceWire, VoiceWireHandlers } from "./voiceEngineTypes";
import type { VoiceSeat } from "./voiceSignal";

export interface VoicePlace {
    /** The open view that starts the call. The call outlives it and ends with its sign-in. */
    visit: string;
    accountId: string;
    address: string;
    channelId: string;
    /** For the panel, which also shows while another community is open. */
    channelName: string;
    communityName: string;
}

export interface VoiceCallState extends Omit<VoiceSnapshot, "error"> {
    /** Set during a call, and after its end while there is a reason to show. */
    place?: VoicePlace;
    /** Only the name, such as NotAllowedError. Chromium's messages can quote a session description. */
    error?: string;
    /** Why the sign-in of the call ended, if the host said so. */
    removal?: Removal;
}

/** The calls of native.ts. Vencord passes them on in the order they are made. */
export interface VoiceNative {
    voiceStart(visit: string, key: string, channelId: string, seat: VoiceSeat): Promise<void>;
    voiceConnect(key: string): Promise<void>;
    voiceNext(key: string): Promise<VoiceNews>;
    voiceSend(key: string, text: string): Promise<void>;
    voiceDisconnect(key: string): Promise<void>;
    voiceStop(key: string): Promise<void>;
}

type Parts = Omit<VoiceDevices, "connect"> & {
    native: VoiceNative;
    newKey(): string;
    /** Whether the member has just clicked or pressed a key. */
    clicked(): boolean;
};

export function createVoiceCall({ native, newKey, clicked, ...devices }: Parts) {
    const listeners = new Set<() => void>();
    let place: VoicePlace | undefined;
    let key: string | undefined;
    let starting = false;
    let removal: Removal | undefined;
    // One line for everything, so a late close can never hit the next socket.
    let line: Promise<unknown> = Promise.resolve();
    function inLine<T>(run: () => Promise<T>) {
        const result = line.then(run);
        line = result.catch(() => {});
        return result;
    }

    function connect(handlers: VoiceWireHandlers): VoiceWire {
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
                const { frames, closed, status, removal: why, over } = await native.voiceNext(mine);
                for (const frame of frames) if (open) handlers.message(frame);
                // The main process has ended the whole call, for example with its view.
                if (open && over) return leave();
                if (open && closed && why) removal = why;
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

    const engine = createVoiceEngine({ ...devices, connect }, () => refresh());
    let state: VoiceCallState = current();
    function current(): VoiceCallState {
        const { error, ...snapshot } = engine.snapshot();
        return {
            ...snapshot, ...starting && { phase: "joining" as const, ended: undefined }, place, ...removal && { removal },
            ...error !== undefined && { error: error instanceof Error ? error.name : "Error" }
        };
    }
    function refresh() {
        // Over for good, not only between two tries.
        if (!starting && engine.snapshot().phase === "idle") stopNative();
        state = current();
        for (const listener of [...listeners]) listener();
    }
    function stopNative() {
        const old = key;
        key = undefined;
        if (old) inLine(() => native.voiceStop(old)).catch(() => {});
    }

    /** With a reason, the screens go on showing what the call was. */
    function leave(reason?: VoiceEnd, why?: Removal) {
        starting = false;
        removal = why;
        if (!reason) place = undefined;
        engine.leave(reason);
    }

    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        snapshot: () => state,
        /** Opens the microphone, so it does nothing without a click. */
        async join(next: VoicePlace, seat: VoiceSeat) {
            if (!clicked()) return;
            leave();
            place = { ...next };
            const mine = key = newKey();
            starting = true;
            refresh();
            try {
                await inLine(() => native.voiceStart(next.visit, mine, next.channelId, seat));
            } catch {
                // This view has no sign-in, or its host no voice.
                if (key === mine) leave("unsupported");
                return;
            }
            // The member may have left meanwhile.
            if (key !== mine) return;
            starting = false;
            await engine.join(next.channelId, seat);
        },
        leave: (reason?: VoiceEnd) => leave(reason),
        /** For a view, a community or an account that is no longer there. */
        leaveIf(gone: (place: VoicePlace) => boolean) { if (place && gone(place)) leave(); },
        /** For a sign-in that is over. Ends a running call, and leaves what an ended one says. */
        signedOut(gone: (place: VoicePlace) => boolean, why?: Removal) {
            if (key && place && gone(place)) leave(why && "session", why);
        },
        setMuted: engine.setMuted,
        setDeafened: engine.setDeafened,
        changeMicrophone: engine.changeMicrophone,
        networkChanged: engine.networkChanged
    };
}

export type VoiceCall = ReturnType<typeof createVoiceCall>;

/** Runs `watch` when a call starts, and what it returns when the call is over. */
export function duringCalls(call: Pick<VoiceCall, "subscribe" | "snapshot">, watch: () => () => void) {
    let stop: (() => void) | undefined;
    return call.subscribe(() => {
        const running = call.snapshot().phase !== "idle";
        if (running) stop ??= watch();
        else if (stop) {
            stop();
            stop = undefined;
        }
    });
}
