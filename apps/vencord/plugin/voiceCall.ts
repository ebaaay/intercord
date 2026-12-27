// The one voice call of this window. Views come and go; the call stays until the
// member ends it or something in docs/voice-chat.md does. Views subscribe here
// and never touch the engine or the main process themselves.
import type { VoiceNews } from "./voiceBridge";
import { createVoiceEngine, type VoiceDevices, type VoiceSeat, type VoiceSnapshot, type VoiceWire, type VoiceWireHandlers } from "./voiceEngine";

/** Where the call is, kept so that the panel can name it and lead back to it. */
export interface VoicePlace {
    address: string;
    communityId: string;
    community: string;
    channelId: string;
    channel: string;
    /** This member's own ID in the community. */
    memberId: string;
}

export interface VoiceCallState extends VoiceSnapshot {
    /** Set during a call, and after its end until the member dismisses the reason. */
    place?: VoicePlace;
}

/** The calls of native.ts. Vencord passes them on in the order they are made. */
export interface VoiceNative {
    voiceStart(visit: string, key: string): Promise<void>;
    voiceConnect(key: string): Promise<void>;
    voiceNext(key: string): Promise<VoiceNews>;
    voiceSend(key: string, text: string): Promise<void>;
    voiceDisconnect(key: string): Promise<void>;
    voiceStop(key: string): Promise<void>;
}

type Parts = Omit<VoiceDevices, "connect"> & {
    native: VoiceNative;
    key(): string;
    /** Whether Discord itself has a call. Two calls would both use the microphone. */
    discordCall(): boolean;
};

export function createVoiceCall({ native, key: newKey, discordCall, ...devices }: Parts) {
    const listeners = new Set<() => void>();
    let place: VoicePlace | undefined;
    let key: string | undefined;
    // One line for everything, so a late close can never hit the next socket.
    let line: Promise<unknown> = Promise.resolve();
    const inLine = <T>(run: () => Promise<T>) => {
        const result = line.then(run);
        line = result.catch(() => {});
        return result;
    };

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
                const { frames, closed, status } = await native.voiceNext(mine);
                for (const frame of frames) if (open) handlers.message(frame);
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
    let state: VoiceCallState = engine.snapshot();
    function refresh() {
        const snapshot = engine.snapshot();
        // Over for good, not only between two tries.
        if (snapshot.phase === "idle") stopNative();
        state = { ...snapshot, place };
        for (const listener of [...listeners]) listener();
    }
    function stopNative() {
        const old = key;
        key = undefined;
        if (old) inLine(() => native.voiceStop(old)).catch(() => {});
    }

    function leave() {
        engine.leave();
        place = undefined;
        refresh();
    }

    return {
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        snapshot: () => state,
        /** Only for a click. `visit` is the open view of the community. Returns false during a call in Discord. */
        join(next: VoicePlace, visit: string, seat: VoiceSeat) {
            if (discordCall()) return false;
            engine.leave();
            place = next;
            const mine = key = newKey();
            inLine(() => native.voiceStart(visit, mine)).catch(() => {});
            void engine.join(next.channelId, seat);
            return true;
        },
        leave,
        /** As in Discord, unmuting also ends deafening. */
        toggleMute() {
            const { muted, deafened } = state;
            if (deafened) engine.setDeafened(false);
            engine.setMuted(deafened ? false : !muted);
        },
        toggleDeafen: () => engine.setDeafened(!state.deafened),
        /** The member joined a call in Discord. */
        discordCallStarted() {
            if (state.phase !== "idle") engine.leave("discord");
        },
        /** The community no longer offers voice, or its channel is gone. */
        lost(communityId: string) {
            if (place?.communityId === communityId && state.phase !== "idle") engine.leave("denied");
        },
        /** Hides the reason why the last call ended. */
        dismiss() { if (state.phase === "idle") leave(); },
        changeMicrophone: engine.changeMicrophone,
        networkChanged: engine.networkChanged
    };
}

export type VoiceCall = ReturnType<typeof createVoiceCall>;
