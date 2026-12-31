import { classes } from "@utils/misc";
import { findCssClassesLazy } from "@webpack";
import { useLayoutEffect, useRef, useState } from "@webpack/common";
import type { KeyboardEvent, ReactNode, RefObject } from "react";

import { ColoredName } from "./ColoredName";
import { MemberAvatar } from "./DiscordMessage";
import { type Names, type Suggestion, suggestMentions } from "./mentions";

// The parts of Discord's editor that its own suggestions use.
export interface Editor {
    getCurrentWord(): { word: string | null; };
    insertAutocomplete(text: string): void;
}

const css = findCssClassesLazy("autocomplete", "autocompleteInner", "autocompleteRowVertical", "autocompleteRowContent",
    "autocompleteRowContentPrimary", "autocompleteRowContentSecondary", "autocompleteRowIcon", "base", "contentTitle");
const LIST = "ic-mention-list";
const optionId = (index: number) => LIST + "-" + index;
const field = "[contenteditable=true],textarea";

// The working text box, for a Discord build whose editor cannot be used.
export function plainEditor(box: HTMLTextAreaElement, write: (text: string) => void): Editor {
    const start = () => box.value.slice(0, box.selectionStart).search(/\S*$/);
    return {
        getCurrentWord: () => ({ word: box.selectionStart === box.selectionEnd ? box.value.slice(start(), box.selectionStart) : null }),
        insertAutocomplete(text) {
            const from = start(), rest = box.value.slice(box.selectionEnd);
            write(box.value.slice(0, from) + text + " " + rest);
            // The new text is there after the render.
            requestAnimationFrame(() => box.setSelectionRange(from + text.length + 1, from + text.length + 1));
        }
    };
}

// Suggestions for the word at the caret. Focus stays in the text box, and the
// box names the current entry for a screen reader, as in Discord.
export function useMentionPicker({ names, all, recent, text, box, editor, pick, pictures }: {
    pictures?: Set<string>;
    names?: Names; all: boolean; recent: () => string[]; text: string;
    box: RefObject<HTMLElement | null>; editor: () => Editor | null | undefined; pick: (suggestion: Suggestion) => string;
}) {
    const [query, setQuery] = useState<string>();
    const [index, setIndex] = useState(0);
    // The word that Escape closed the list for.
    const closed = useRef<string | undefined>(undefined);
    const found = names && query !== undefined ? suggestMentions(query, names, all, recent()) : [];
    const open = found.length > 0;
    const current = Math.min(index, found.length - 1);

    function look() {
        const target = box.current?.ownerDocument.activeElement;
        const word = names && target?.matches(field) && box.current?.contains(target) ? editor()?.getCurrentWord().word : undefined;
        if (word !== closed.current) closed.current = undefined;
        const next = word?.startsWith("@") && closed.current === undefined ? word.slice(1) : undefined;
        if (next === query) return;
        setQuery(next);
        setIndex(0);
    }
    useLayoutEffect(look, [text, names]);

    useLayoutEffect(() => {
        const input = open ? box.current?.querySelector<HTMLElement>(field) : undefined;
        if (!input) return;
        const state = { "aria-autocomplete": "list", "aria-haspopup": "listbox", "aria-expanded": "true", "aria-controls": LIST, "aria-activedescendant": optionId(current) };
        const before = Object.keys(state).map(name => [name, input.getAttribute(name)] as const);
        for (const [name, value] of Object.entries(state)) input.setAttribute(name, value);
        box.current?.querySelector("#" + optionId(current))?.scrollIntoView({ block: "nearest" });
        return () => {
            for (const [name, value] of before) if (value === null) input.removeAttribute(name);
            else input.setAttribute(name, value);
        };
    }, [open, current, query]);

    function choose(suggestion: Suggestion) {
        setQuery(undefined);
        editor()?.insertAutocomplete(pick(suggestion));
    }

    function keyDown(event: KeyboardEvent) {
        const { key, shiftKey, ctrlKey, altKey, metaKey, nativeEvent } = event;
        if (!open || nativeEvent.isComposing || shiftKey || ctrlKey || altKey || metaKey || !(event.target as Element).matches?.(field)) return false;
        // A finished name needs no other key, as in Discord.
        const exact = key === " " && query && found.length === 1 && found[0].name.toLowerCase() === query.toLowerCase();
        if (key === "ArrowDown" || key === "ArrowUp") setIndex((current + (key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
        else if (key === "Enter" || key === "Tab" || exact) {
            // Holding Enter must not pick and then send.
            if (!event.repeat) choose(found[current]);
        } else if (key === "Escape") {
            closed.current = "@" + query;
            setQuery(undefined);
        } else return false;
        event.preventDefault();
        event.stopPropagation();
        return true;
    }

    const list: ReactNode = open && <div className={classes("ic-mention-picker", css.autocomplete)}>
        <div className={css.autocompleteInner}>
            <div className={css.contentTitle} id={LIST + "-title"}>{query ? <>{all ? "Members and roles" : "Members"} matching <strong><bdi>@{query}</bdi></strong></> : "Members"}</div>
            <div role="listbox" id={LIST} aria-labelledby={LIST + "-title"}>
                {found.map((entry, i) => <div key={entry.kind + entry.id} id={optionId(i)} role="option" aria-selected={i === current}
                    className={css.autocompleteRowVertical} onMouseMove={() => { if (i !== current) setIndex(i); }}
                    // The text box keeps the focus.
                    onMouseDown={event => event.preventDefault()} onClick={() => choose(entry)}>
                    <div className={classes(css.base, i === current && "ic-mention-current")}>
                        <div className={css.autocompleteRowContent}>
                            {entry.kind === "member" && <div className={css.autocompleteRowIcon}><MemberAvatar member={entry.member} size={32}
                                // A suggestion never asks Discord for a picture that no row has shown.
                                cached={src => !entry.member.profile?.avatar || pictures?.has(src) === true} /></div>}
                            <div className={css.autocompleteRowContentPrimary}>{entry.kind === "member"
                                ? <bdi><ColoredName member={entry.member} /></bdi>
                                : <bdi style={entry.kind === "role" && entry.role.color ? { color: entry.role.color } : undefined}>@{entry.name}</bdi>}</div>
                            <div className={css.autocompleteRowContentSecondary}>{entry.kind === "member"
                                ? entry.member.profile?.username && <bdi>{entry.member.profile.username}</bdi>
                                : entry.kind === "role" ? "Notify users with this role who have permission to view this channel."
                                    : "Notify everyone who has permission to view this channel."}</div>
                        </div>
                    </div>
                </div>)}
            </div>
        </div>
    </div>;
    return { list, keyDown, look, close: () => setQuery(undefined) };
}
