// The one voice call of this window, for every view that shows or controls it.
// The engine has the microphone and the audio, and the main process the socket.
// Uses only browser APIs, so the voice harness runs the same code.
import type { Removal } from "./chat";
import { createVoiceEngine } from "./voiceEngine.ts";
import type { VoiceDevices, VoiceEnd, VoiceSnapshot } from "./voiceEngineTypes";
import type { StageResult, StageStep } from "./stageCall";
import type { VoiceSeat, VoiceVersion } from "./voiceSignal";
import { createWires, type WireNative } from "./voiceWire.ts";

export interface VoicePlace {
    /** The open view that starts the call. The call outlives it and ends with its sign-in. */
    visit: string;
    accountId: string;
    address: string;
    channelId: string;
    /** For the panel, which also shows while another community is open. */
    channelName: string;
    communityName: string;
    /** This member there, and whether they may share a camera or screen. */
    memberId?: string;
    canStream?: boolean;
    /** Set in a stage: what the member may do besides listening. */
    stage?: { canAsk: boolean; canModerate: boolean; };
}

export interface VoiceCallState extends Omit<VoiceSnapshot, "error"> {
    /** Set during a call, and after its end while there is a reason to show. */
    place?: VoicePlace;
    /** Only the name, such as NotAllowedError. Chromium's messages can quote a session description. */
    error?: string;
    /** Why the sign-in of the call ended, if the host said so. */
    removal?: Removal;
}

export interface VoiceNative extends WireNative {
    /** Returns the version of the call's messages. */
    voiceStart(visit: string, key: string, channelId: string, seat: VoiceSeat): Promise<VoiceVersion>;
    voiceStage(key: string, step: StageStep): Promise<StageResult>;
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
    const wires = createWires(native, () => leave(), why => { removal = why; });

    const engine = createVoiceEngine({ ...devices, connect: wires.connect }, () => refresh());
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
        if (!starting && engine.snapshot().phase === "idle") {
            key = undefined;
            wires.stop();
        }
        state = current();
        for (const listener of [...listeners]) listener();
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
        /** The main process knows the running call by it. */
        callKey: () => starting ? undefined : key,
        relayUrl: engine.relayUrl,
        /** Opens the microphone, so it does nothing without a click. */
        async join(next: VoicePlace, wanted: VoiceSeat) {
            if (!clicked()) return;
            const seat = next.stage ? "listen" : wanted;
            leave();
            place = { ...next };
            const mine = key = newKey();
            starting = true;
            refresh();
            // The view may have no sign-in, or its host no voice.
            const started = await wires.start(mine, () => native.voiceStart(next.visit, mine, next.channelId, seat)).catch(() => leave("unsupported"));
            // The member may have left meanwhile.
            if (!started || key !== mine) return;
            starting = false;
            await engine.join(next.channelId, seat, started.answer === 2 ? 2 : 1, !!next.stage);
        },
        /**
         * A step in the stage of the running call. `speak` opens the microphone, after the host has agreed, and so
         * needs a click. Undefined if there was none, or no stage.
         */
        async stageStep(step: StageStep): Promise<StageResult | undefined> {
            const mine = key;
            if (!mine || starting || !place?.stage || step.do === "speak" && !clicked()) return;
            const result: StageResult = await native.voiceStage(mine, step).catch(() => ({ state: "unclear" }));
            // The member may have left meanwhile, or have gone to another call.
            if (key !== mine) return;
            if (step.do === "speak" && result.state === "done") void engine.speak();
            return result;
        },
        /** Back to the audience. Closes the microphone at once, whatever the host says. */
        listen: () => void engine.listen(),
        leave: (reason?: VoiceEnd) => leave(reason),
        /** For a view, a community or an account that is no longer there. */
        leaveIf(gone: (place: VoicePlace) => boolean) { if (place && gone(place)) leave(); },
        /** For a sign-in that is over. Ends a running call, and leaves what an ended one says. */
        signedOut(gone: (place: VoicePlace) => boolean, why?: Removal) {
            if (key && place && gone(place)) leave(why && "session", why);
        },
        /** The community has read its channels again. The host decides, and this is only for the buttons. */
        setCanStream(of: (place: VoicePlace) => boolean | undefined) {
            const canStream = place && of(place);
            if (!place || canStream === undefined || canStream === place.canStream) return;
            place = { ...place, canStream };
            refresh();
        },
        /** The same for what the member may do in a stage. */
        setStage(of: (place: VoicePlace) => VoicePlace["stage"]) {
            const next = place?.stage && of(place);
            if (!place || !next || next.canAsk === place.stage!.canAsk && next.canModerate === place.stage!.canModerate) return;
            place = { ...place, stage: next };
            refresh();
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
