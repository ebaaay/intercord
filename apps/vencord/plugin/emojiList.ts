// The custom emoji and stickers of an open community. Each list is read once, and again after
// each notice, each own change and each answer that says it is old.
import type { CustomEmoji, ExpressionAction, ExpressionResult, PictureAnswer, PictureName, Sticker } from "./expressions";
import { createPictures, type Pictures } from "./expressionPictures";

const RETRY_MS = [5_000, 30_000, 120_000];

export interface EmojiView {
    // The oldest first. Missing until the first answer.
    list?: CustomEmoji[];
    byId: Map<string, CustomEmoji>;
    pictures: Pictures;
}

export interface StickerView {
    list?: Sticker[];
    byId: Map<string, Sticker>;
    pictures: Pictures;
    // No answer has come yet, and the last try failed.
    failed?: boolean;
}

interface Visit {
    expressions: (action: ExpressionAction) => Promise<ExpressionResult>;
    expressionPicture: (name: PictureName) => Promise<PictureAnswer>;
}

// Names of Unicode emoji, which Discord's editor turns into those at once. Only the view knows them.
let taken: (name: string) => boolean = () => false;
export function takeNames(unicode: typeof taken) { taken = unicode; }

// Two emoji can have one name. As in Discord, the later ones get a number, and the
// first one too if a Unicode emoji has the name.
export function emojiLabels(list: CustomEmoji[] = []) {
    const used = new Map<string, number>();
    return list.map(emoji => {
        const count = used.get(emoji.name) ?? Number(taken(emoji.name));
        used.set(emoji.name, count + 1);
        return { emoji, label: `:${emoji.name}${count ? "~" + count : ""}:`, token: `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>` };
    });
}

// Asks for a list, once more if a notice came meanwhile, and again after a failure.
function createReader(ask: () => Promise<ExpressionResult>, take: (result: ExpressionResult) => boolean, failed: () => void = () => {}) {
    let running: Promise<boolean> | undefined, again = false, stopped = false, tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read(): Promise<boolean> {
        clearTimeout(timer);
        const result: ExpressionResult = await ask().catch(() => ({ state: "unclear" }));
        if (stopped || result.state === "unauthorized") return false;
        if (again) {
            // This answer may be older than the notice that came meanwhile.
            again = false;
            return read();
        }
        if (!take(result)) {
            const delay = Math.max(RETRY_MS[tries++] ?? 0, result.state === "limited" ? result.seconds * 1000 : 0);
            if (tries <= RETRY_MS.length) timer = setTimeout(() => void refresh(), delay * (1 + Math.random()));
            failed();
            return false;
        }
        tries = 0;
        return true;
    }
    // Whether the list is now as the host has it.
    function refresh() {
        if (stopped) return Promise.resolve(false);
        if (running) again = true;
        return running ??= read().finally(() => { running = undefined; });
    }
    return {
        refresh,
        stop() {
            stopped = true;
            clearTimeout(timer);
        }
    };
}

// The newest view of a list. The same list keeps its view, so that no message is drawn again.
function createView<T extends { list?: { id: string; }[]; }>(first: T) {
    const listeners = new Set<(view: T) => void>();
    let view = first;
    return {
        view: () => view,
        set(next: T) {
            view = next;
            for (const changed of listeners) changed(view);
        },
        subscribe(changed: (view: T) => void) {
            listeners.add(changed);
            return () => { listeners.delete(changed); };
        },
        stop: () => listeners.clear()
    };
}
const byId = <T extends { id: string; }>(list: T[]) => new Map(list.map(item => [item.id, item]));
const same = (list: unknown, other: unknown) => JSON.stringify(list) === JSON.stringify(other);

// Without `listed` the host has no custom emoji. The pictures of everything else come from here too.
export function createEmojiList({ expressions, expressionPicture }: Visit, guildId: string, listed = true, withStickers = false) {
    const pictures = createPictures(expressionPicture, name => {
        if ("sticker" in name) void stickerReader.refresh();
        else if (listed && !("banner" in name)) void emojiReader.refresh();
    });
    const emoji = createView<EmojiView>({ byId: new Map(), pictures }), stickers = createView<StickerView>({ byId: new Map(), pictures });
    const emojiReader = createReader(() => expressions({ action: "list", guildId }), result => {
        if (result.state !== "list") return false;
        if (!same(result.emojis, emoji.view().list)) emoji.set({ list: result.emojis, pictures, byId: byId(result.emojis) });
        return true;
    });
    const stickerReader = createReader(() => expressions({ action: "stickers", guildId }), result => {
        if (result.state !== "stickers") return false;
        if (!same(result.stickers, stickers.view().list)) stickers.set({ list: result.stickers, pictures, byId: byId(result.stickers) });
        return true;
    }, () => { if (!stickers.view().list && !stickers.view().failed) stickers.set({ ...stickers.view(), failed: true }); });
    type Change = ExpressionAction extends infer A ? A extends { action: "list" | "stickers"; } ? never : Omit<A, "guildId"> : never;
    let stopped = false;
    return {
        view: emoji.view,
        subscribe: emoji.subscribe,
        stickers: withStickers ? { view: stickers.view, subscribe: stickers.subscribe, refresh: stickerReader.refresh } : undefined,
        // Whether the emoji are now as the host has them.
        refresh() {
            if (stopped) return Promise.resolve(false);
            pictures.retry();
            if (withStickers) void stickerReader.refresh();
            return listed ? emojiReader.refresh() : Promise.resolve(false);
        },
        // The list is read again whatever the answer, because an unclear one may have changed it.
        async change(action: Change): Promise<ExpressionResult> {
            if (stopped) return { state: "unauthorized" };
            const result: ExpressionResult = await expressions({ ...action, guildId } as ExpressionAction).catch(() => ({ state: "unclear" }));
            if (action.action === "roleIcon" || action.action === "banner" || result.state === "invalid") return result;
            const read = await (/Sticker$/.test(action.action) ? stickerReader : emojiReader).refresh();
            return !read && result.state === "unclear" ? { state: "unclear", unread: true } : result;
        },
        stop() {
            stopped = true;
            for (const part of [emojiReader, stickerReader, emoji, stickers, pictures]) part.stop();
        }
    };
}
export type EmojiList = ReturnType<typeof createEmojiList>;
