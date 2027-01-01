import { useEffect, useRef } from "@webpack/common";

import { discordText } from "./discordText";
import { ARCHIVE_MINUTES, type ForumThread } from "./forum";

export const hideAfter = () => discordText("FGjMZS", "Hide After Inactivity");
const names = { 60: ["cs8A1c", "1 Hour"], 1440: ["zFKbrF", "24 Hours"], 4320: ["TmPIZX", "3 Days"], 10080: ["/7i2el", "1 Week"] } as const;
export const closingChoices = () => ARCHIVE_MINUTES.map(value => ({ value, label: discordText(names[value][0], names[value][1]) }));
// What a host takes if nobody chooses.
export const DEFAULT_MINUTES = 1440;

// Room for a clock here that is ahead of the host's.
const LATE_MS = 2000;

// The host sends no notice when a thread closes by itself, so read again once the time of
// the next one has passed. If something else than a message started the time again, the
// answer still shows it open, and the reads that come anyway find it closed later.
// The room is part of the time, or a redraw within it would end the wait without a read.
export function useClosing(threads: ForumThread[], read: () => void) {
    const latest = useRef(read);
    latest.current = read;
    const now = Date.now();
    const next = Math.min(...threads.flatMap(({ archived, autoArchive, activityAt }) => {
        const at = Date.parse(activityAt) + (autoArchive ?? Infinity) * 60_000 + LATE_MS;
        return archived || at <= now ? [] : [at];
    }));
    useEffect(() => {
        if (next === Infinity) return;
        const timer = setTimeout(() => latest.current(), next - Date.now());
        return () => clearTimeout(timer);
    }, [next]);
}
