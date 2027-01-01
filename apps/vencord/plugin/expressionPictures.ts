// The pictures of emoji, stickers, role icons and the banner that an open community has shown. They
// stay in memory only, and go with the view: with another community, sign-in or
// account.
import type { IconImage } from "./communityIconCache";
import { MAX_LARGE_BYTES, type PictureAnswer, type PictureName, pictureKey } from "./expressions";

const AT_ONCE = 4;
// A host allows each member about 20 requests a second for everything together.
// After the first few, pictures take at most a third of that.
const BURST = 8;
const GAP_MS = 150;
// Text of about 12 MiB of pictures. All of a community's are usually far below 1 MiB.
export const MAX_KEPT = 16 * 1024 * 1024;
const RETRY_MS = [5_000, 30_000, 120_000];

type State = "waiting" | "ready" | "missing" | "failed";
interface Entry { name: PictureName; state: State; src?: string; users: number; tries: number; timer?: ReturnType<typeof setTimeout>; }
// "missing": the host has no such picture any more. "failed": it did not come.
export type Shown = { state: Exclude<State, "ready">; } | { state: "ready"; src: string; };

const states = { waiting: { state: "waiting" }, missing: { state: "missing" }, failed: { state: "failed" } } as const;

export function pictureSource(image: unknown) {
    const { type, data } = (image ?? {}) as Partial<IconImage>;
    if ((type === "image/png" || type === "image/jpeg") && typeof data === "string" && data.length <= 4 * Math.ceil(MAX_LARGE_BYTES / 3) &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(data)) return `data:${type};base64,${data}`;
}

export function createPictures(load: (name: PictureName) => Promise<PictureAnswer>, gone: (name: PictureName) => void = () => {}) {
    // In the order of their last use.
    const entries = new Map<string, Entry & { shown: Shown; }>();
    const listeners = new Set<() => void>();
    const waiting: string[] = [];
    let running = 0, kept = 0, stopped = false, free = BURST, counted = Date.now(), pausedUntil = 0;
    let wake: ReturnType<typeof setTimeout> | undefined;
    const changed = () => listeners.forEach(listener => listener());

    function drop(key: string) {
        const entry = entries.get(key);
        clearTimeout(entry?.timer);
        kept -= entry?.src?.length ?? 0;
        entries.delete(key);
    }
    // Only what nothing shows gives way.
    function makeRoom(size: number) {
        for (const [key, entry] of entries) {
            if (kept + size <= MAX_KEPT) return true;
            if (!entry.users && entry.src) drop(key);
        }
        return kept + size <= MAX_KEPT;
    }
    function settle(key: string, answer: Exclude<PictureAnswer, { waitMs: number; }>) {
        const entry = entries.get(key);
        if (!entry) return;
        const src = answer === "missing" ? undefined : pictureSource(answer);
        if (src && makeRoom(src.length)) {
            kept += src.length;
            Object.assign(entry, { state: "ready", src, shown: { state: "ready", src } });
        } else {
            const state = answer === "missing" ? "missing" : "failed";
            Object.assign(entry, { state, shown: states[state] });
            const delay = answer === undefined ? RETRY_MS[entry.tries++] : undefined;
            // Views that failed together do not return together.
            if (delay) entry.timer = setTimeout(() => ask(key), delay * (1 + Math.random()));
        }
        changed();
        if (answer === "missing") gone(entry.name);
    }
    // How long until the next one may start.
    function wait() {
        const now = Date.now();
        free = Math.min(BURST, free + Math.max(0, now - counted) / GAP_MS);
        counted = now;
        return Math.max(pausedUntil - now, free >= 1 ? 0 : (1 - free) * GAP_MS);
    }
    function next() {
        while (running < AT_ONCE && waiting.length) {
            const pause = wait();
            if (pause > 0) {
                clearTimeout(wake);
                wake = setTimeout(next, Math.ceil(pause));
                return;
            }
            const key = waiting.shift()!, entry = entries.get(key);
            if (!entry) continue;
            // Its row has scrolled away before its turn came.
            if (!entry.users) {
                drop(key);
                continue;
            }
            running++;
            free--;
            void load(entry.name).catch(() => undefined).then(answer => {
                running--;
                if (stopped) return;
                if (answer && typeof answer === "object" && "waitMs" in answer) {
                    // Too many requests. All pictures wait, this one is the next, and none has failed.
                    pausedUntil = Math.max(pausedUntil, Date.now() + answer.waitMs);
                    waiting.unshift(key);
                } else settle(key, answer);
                next();
            });
        }
    }
    function ask(key: string) {
        if (stopped || waiting.includes(key)) return;
        waiting.push(key);
        next();
    }

    return {
        read: (name: PictureName): Shown => entries.get(pictureKey(name))?.shown ?? states.waiting,
        // For as long as something shows it. What is not on the screen only hears of it.
        use(name: PictureName, listener: () => void, onScreen = true) {
            if (!onScreen) {
                listeners.add(listener);
                return () => { listeners.delete(listener); };
            }
            const key = pictureKey(name), old = entries.get(key);
            const entry = old ?? { name, state: "waiting" as const, shown: states.waiting, users: 0, tries: 0 };
            entries.delete(key);
            entries.set(key, entry);
            entry.users++;
            listeners.add(listener);
            if (!old) ask(key);
            return () => {
                entry.users--;
                listeners.delete(listener);
            };
        },
        // The host may answer again. Only what shows and has used up its own tries.
        retry() {
            for (const [key, entry] of entries) {
                if (!entry.users || entry.state !== "failed" || entry.tries <= RETRY_MS.length) continue;
                entry.tries = 0;
                ask(key);
            }
        },
        // The bytes looked right, but the browser could not draw them.
        broken(name: PictureName) {
            const entry = entries.get(pictureKey(name));
            if (!entry?.src) return;
            kept -= entry.src.length;
            Object.assign(entry, { state: "failed", src: undefined, shown: states.failed });
            changed();
        },
        stop() {
            stopped = true;
            clearTimeout(wake);
            for (const key of [...entries.keys()]) drop(key);
            waiting.length = 0;
            listeners.clear();
        }
    };
}
export type Pictures = ReturnType<typeof createPictures>;
