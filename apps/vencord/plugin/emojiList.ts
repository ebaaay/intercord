// The custom emoji of an open community. The list is read once, and again after
// each notice, each own change and each answer that says it is old.
import type { CustomEmoji, ExpressionAction, ExpressionResult, PictureAnswer, PictureName } from "./expressions";
import { createPictures, type Pictures } from "./expressionPictures";

const RETRY_MS = [5_000, 30_000, 120_000];

export interface EmojiView {
    // The oldest first. Missing until the first answer.
    list?: CustomEmoji[];
    byId: Map<string, CustomEmoji>;
    pictures: Pictures;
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

export function createEmojiList({ expressions, expressionPicture }: Visit, changed: (view: EmojiView) => void) {
    const pictures = createPictures(expressionPicture, () => void refresh());
    let view: EmojiView = { byId: new Map(), pictures };
    let guildId: string | undefined, running: Promise<boolean> | undefined, again = false, stopped = false, tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function read(): Promise<boolean> {
        clearTimeout(timer);
        const result: ExpressionResult = await expressions({ action: "list", guildId: guildId! }).catch(() => ({ state: "unclear" }));
        if (stopped || result.state === "unauthorized") return false;
        if (again) {
            // This answer may be older than the notice that came meanwhile.
            again = false;
            return read();
        }
        if (result.state !== "list") {
            const delay = Math.max(RETRY_MS[tries++] ?? 0, result.state === "limited" ? result.seconds * 1000 : 0);
            if (tries <= RETRY_MS.length) timer = setTimeout(() => void refresh(), delay * (1 + Math.random()));
            return false;
        }
        tries = 0;
        const list = result.emojis;
        // The same view for the same list, so that no message is drawn again.
        if (JSON.stringify(list) !== JSON.stringify(view.list)) changed(view = { list, pictures, byId: new Map(list.map(emoji => [emoji.id, emoji])) });
        return true;
    }
    // Whether the list is now as the host has it.
    function refresh(guild = guildId) {
        if (!guild || stopped) return Promise.resolve(false);
        guildId = guild;
        if (running) again = true;
        return running ??= read().finally(() => { running = undefined; });
    }
    type Change = ExpressionAction extends infer A ? A extends { action: "list"; } ? never : Omit<A, "guildId"> : never;
    return {
        view: () => view,
        refresh,
        // The list is read again whatever the answer, because an unclear one may have changed it.
        async change(action: Change): Promise<ExpressionResult> {
            if (!guildId || stopped) return { state: "unauthorized" };
            const result: ExpressionResult = await expressions({ ...action, guildId } as ExpressionAction).catch(() => ({ state: "unclear" }));
            if (action.action !== "roleIcon" && result.state !== "invalid") await refresh();
            return result;
        },
        // For the icons of roles, on a host without emoji of its own.
        bind(guild: string) { guildId = guild; },
        stop() {
            stopped = true;
            clearTimeout(timer);
            pictures.stop();
        }
    };
}
export type EmojiList = ReturnType<typeof createEmojiList>;
