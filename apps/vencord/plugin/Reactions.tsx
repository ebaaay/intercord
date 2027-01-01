import ErrorBoundary from "@components/ErrorBoundary";
import { getIntlMessage } from "@utils/discord";
import { classes } from "@utils/misc";
import { findByCodeLazy, findComponentByCodeLazy, findCssClassesLazy, findExportedComponentLazy } from "@webpack";
import { Clickable, Popout, showToast, Tooltip, useLayoutEffect, useRef, useState } from "@webpack/common";

import type { Message } from "./chat";
import { discordText } from "./discordText";
import { hasRoom, type Reaction } from "./membershipReactions";
import { RateLimitedResponse } from "./rateLimit";
import { returnToRow } from "./rowFocus";

// Discord's own parts. Its reaction button is not among them, because a click
// on it goes to Discord. The pictures are files of Discord's app.
const style = findCssClassesLazy("reactions", "reaction", "reactionInner", "reactionMe", "reactionReadOnly", "reactionCount", "reactionBtn", "forceShow", "icon");
export const Emoji = findComponentByCodeLazy(".emojiId&&", ".emojiName&&", ".src?null:");
const Picker = findComponentByCodeLazy("legacyHeaderClassName:", "headerClassName:");
export const ReactionIcon = findExportedComponentLazy("ReactionIcon");
const reactionLabel: (me: boolean, count: number, emoji: { name: string; }) => string =
    findByCodeLazy(".formatToPlainString(", "{reactions:", ",emojiName:");

// EmojiIntention.NO_CUSTOM_EMOJI. The one for reactions would add Super Reactions.
const UNICODE_ONLY = 14;

// What this member may do here. Everyone may take back their own.
export interface Reacting {
    set: (message: Message, emoji: string, reacted: boolean) => Promise<void>;
    join: boolean;
    add: boolean;
}

export const addReaction = () => discordText("lfIHs4", "Add Reaction");

export function reactionError(error: unknown) {
    return error instanceof RateLimitedResponse ? discordText("Whhv4w", "You are being rate limited.") : getIntlMessage("INLINE_NOTICE_GENERIC_ERROR");
}

export function setReaction({ set }: Reacting, message: Message, emoji: string, reacted: boolean) {
    set(message, emoji, reacted).catch(error => showToast({ text: reactionError(error), variant: "critical" }));
}

function label({ emoji, count, me }: Reaction) {
    try {
        return reactionLabel(me, count, { name: emoji });
    } catch {
        return `${emoji}, ${count} ${count === 1 ? "reaction" : "reactions"}`;
    }
}

// Discord's picker as it shows it for channel names, without anyone's custom emoji.
// It gets neither channel nor message, so that nothing of the community reaches it.
export function UnicodePicker({ choose, close }: { choose: (emoji: string) => void; close: () => void; }) {
    return <Picker location="intercord" pickerIntention={UNICODE_ONLY} showOnlyUnicode showAddEmojiButton={false}
        closePopout={close} onNavigateAway={close}
        onSelectEmoji={({ emoji, willClose }: { emoji?: { id?: string; surrogates?: string; optionallyDiverseSequence?: string; }; willClose: boolean; }) => {
            const text = emoji && !emoji.id && (emoji.optionallyDiverseSequence ?? emoji.surrogates);
            if (text) choose(text);
            if (willClose) close();
        }} />;
}

export function ReactionPicker({ choose, close, name = discordText("7Xqzdj", "Reaction Picker"), inDialog }: {
    choose: (emoji: string) => void; close: () => void; name?: string; inDialog?: boolean;
}) {
    const anchor = useRef<HTMLSpanElement>(null);
    return <>
        <span className="ic-reaction-anchor" ref={anchor} aria-hidden />
        <Popout targetElementRef={anchor} position={inDialog ? "bottom" : "left"} align="center" nudgeAlignIntoViewport animation={Popout.Animation.NONE} shouldShow onRequestClose={close}
            renderPopout={() => <div role="dialog" aria-label={name}
                // For React the picker is inside the list of messages, whose arrow keys would move away.
                onKeyDown={e => {
                    if (e.key !== "Escape") return e.stopPropagation();
                    if (!inDialog) return;
                    // Only the picker closes, not the dialog that opened it.
                    e.preventDefault();
                    e.stopPropagation();
                    close();
                }}>
                <ErrorBoundary noop>
                    <UnicodePicker choose={choose} close={close} />
                </ErrorBoundary>
            </div>}>
            {() => null}
        </Popout>
    </>;
}

export function Reactions({ message, reacting, limitTabs }: { message: Message; reacting?: Reacting; limitTabs?: () => void; }) {
    const reactions = message.reactions ?? [];
    const [picking, setPicking] = useState(false);
    const button = useRef<HTMLDivElement>(null);
    // The emoji in use. When its button goes, focus would drop to the page, and
    // Discord would give the same key press to its message box. So move it at once.
    const held = useRef<string | undefined>(undefined);
    const group = useRef<HTMLDivElement>(null);
    const item = useRef<Element | null | undefined>(null);
    function keepFocus() {
        held.current = undefined;
        const { activeElement, body } = document;
        if (activeElement && activeElement !== body && !item.current?.contains(activeElement)) return;
        item.current?.querySelector<HTMLElement>('[role="article"]')?.focus({ preventScroll: true });
    }
    const add = reacting?.add && hasRoom(reactions);
    const shown = reactions.map(({ emoji }) => emoji).join(" ");
    useLayoutEffect(() => {
        limitTabs?.();
        if (held.current && !reactions.some(({ emoji }) => emoji === held.current)) keepFocus();
    }, [shown, add]);
    useLayoutEffect(() => {
        item.current = group.current?.closest("li");
        return () => { if (held.current) keepFocus(); };
    }, []);
    // A right that comes back later must not open the picker again.
    useLayoutEffect(() => { if (!add) setPicking(false); }, [add]);
    return <div ref={group} className={classes("ic-reactions", style.reactions)} role="group" aria-label={discordText("gHp0C4", "Reactions")}
        onBlur={e => { if (e.relatedTarget) held.current = undefined; }}>
        {reactions.map(entry => {
            const { emoji, count, me } = entry;
            const can = !!reacting && (me || reacting.join);
            return <div key={emoji} className={classes(style.reaction, me && style.reactionMe, !can && style.reactionReadOnly)}>
                <Clickable className={style.reactionInner} aria-label={label(entry)} aria-pressed={me} aria-disabled={!can}
                    onFocus={() => { held.current = emoji; }} onClick={() => { if (can) setReaction(reacting, message, emoji, !me); }}>
                    <Emoji emojiName={emoji} size="reaction" animated={false} />
                    <div className={style.reactionCount}>{count}</div>
                </Clickable>
            </div>;
        })}
        {add && <Tooltip text={addReaction()}>{tooltip => <Clickable {...tooltip} innerRef={button} aria-label={addReaction()} aria-expanded={picking}
            className={classes(style.reactionBtn, style.forceShow)} onClick={() => setPicking(open => !open)}>
            <ReactionIcon size="sm" color="currentColor" className={style.icon} />
        </Clickable>}</Tooltip>}
        {add && picking && <ReactionPicker choose={emoji => setReaction(reacting, message, emoji, true)} close={() => {
            setPicking(false);
            returnToRow(button.current);
        }} />}
    </div>;
}
