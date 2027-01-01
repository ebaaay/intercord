import { useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";

import type { Channel } from "./chat";
import { createHostReads, type ReadLifetime, type ReadsHost } from "./hostReads";
import type { useReadState } from "./readState";

type Local = ReturnType<typeof useReadState>;
// Without a host that keeps read state, "mark unread" and the line for new
// messages do not exist.
export type Reads = Local & Partial<Omit<ReturnType<ReturnType<typeof createHostReads>["snapshot"]>, keyof Local>>;

interface Visit {
    reads: ReadsHost;
    onEnding: (lifetime: ReadLifetime) => void;
}

// What was read comes from the host. Pins, mutes and "hide muted" stay local.
export function useMemberReads(local: Local, server?: { channels: Channel[]; readState?: { version: 1; }; memberMentionCounts?: { version: 1; }; }, visit?: Visit, onBehind?: () => void): Reads {
    const [version, refresh] = useState(0);
    // Once a visit has used the host's state, a gateway without it is an outage.
    const known = useMemo<{ visit?: Visit; }>(() => ({}), []);
    if (server?.readState && visit) known.visit = visit;
    const source = visit && known.visit === visit ? visit : undefined;
    const behind = useRef(onBehind);
    behind.current = onBehind;
    const numbered = useRef(false);
    numbered.current = !!server?.memberMentionCounts;
    const host = useMemo(() => source && createHostReads(source.reads, () => refresh(v => v + 1), () => behind.current?.(), () => numbered.current), [source]);
    const channels = server?.channels;
    useLayoutEffect(() => {
        if (!host || !channels) return;
        host.updateChannels(channels);
        refresh(v => v + 1);
    }, [host, channels]);
    useLayoutEffect(() => {
        if (!host || !source) return;
        source.onEnding(host);
        void host.start();
    }, [host, source]);
    return useMemo(() => host ? { ...local, ...host.snapshot() } : local, [local, host, version]);
}
