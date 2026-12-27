// What every page of the server settings shares. SettingsScreen.tsx says how to
// add a page.
import { Button } from "@components/Button";
import { useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { ComponentType, FormEvent, ReactNode, RefObject } from "react";

import type { MemberVisit } from "./Membership";
import type { Directory } from "./room";
import type { SettingsSource } from "./SettingsScreen";

export interface SettingsGuard {
    // `stay` keeps a page on the screen after its right has gone, so that its
    // text can still be copied. Unsaved changes do that by themselves.
    report: (dirty: boolean, busy?: boolean, stay?: boolean) => void;
    // Counts the attempts to leave that were stopped. Zero after release().
    held: number;
    release: () => void;
    // The member has signed out or left, or the community view has closed.
    // Nothing can be saved any more, and nothing stops the window from closing.
    ended: boolean;
}

export interface SettingsPageProps {
    session: MemberVisit;
    // For a window that the page opens: it follows the community by itself, also
    // after the page has gone.
    source: SettingsSource;
    // The newest directory. A page gets a new one as soon as the host sends it.
    server: Directory;
    guard: SettingsGuard;
    // Ask the host for the directory now instead of waiting for its notice.
    onSaved: () => void;
}

export interface SettingsSection {
    id: string;
    label: string;
    page: ComponentType<SettingsPageProps>;
    offered: (server: Directory) => boolean;
}

interface Status { text?: string; urgent?: boolean; focus: number; }

export function useSettingsStatus() {
    const [status, setStatus] = useState<Status>({ focus: 0 });
    return {
        status,
        // A result. It also takes the focus, because the button that had it is
        // often gone afterwards, but never from a field: someone may be typing.
        tell: (text: string, urgent = false) => setStatus(current => ({ text, urgent, focus: current.focus + 1 })),
        // Something that is still going on.
        note: (text?: string) => setStatus(current => ({ ...current, text, urgent: false }))
    };
}

// Always rendered, also when empty: a screen reader announces only what changes
// in a region that it already knows, and only a visible element takes the focus.
function StatusBox({ text, urgent, focus, node }: Status & { node: RefObject<HTMLDivElement | null>; }) {
    useEffect(() => {
        if (focus && !document.activeElement?.matches("input, textarea, select, [contenteditable]")) node.current?.focus();
    }, [focus]);
    return <div ref={node} tabIndex={-1} className="ic-settings-status" data-urgent={urgent || undefined} role="status">{text}</div>;
}

interface FormProps {
    guard: SettingsGuard;
    status: Status;
    dirty: boolean;
    saving: boolean;
    // Whether the changes cannot be saved as they are.
    blocked?: boolean;
    stay?: boolean;
    onSave: () => void;
    onReset: () => void;
    children?: ReactNode;
}

// A page's form. Its content scrolls between the status and the save bar, which
// both stay in view. Enter in a text field saves.
export function SettingsForm({ guard, status, dirty, saving, blocked, stay, onSave, onReset, children }: FormProps) {
    const result = useRef<HTMLDivElement>(null);
    // A page that goes away leaves nothing behind that could hold the window.
    useLayoutEffect(() => {
        guard.report(dirty, saving, stay);
        return () => guard.report(false);
    }, [dirty, saving, stay]);
    const held = guard.held > 0;
    function submit(event: FormEvent) {
        event.preventDefault();
        if (!dirty || saving || blocked || guard.ended) return;
        guard.release();
        onSave();
    }
    return <form className="ic-settings" onSubmit={submit} aria-busy={saving}>
        <StatusBox {...status} node={result} />
        <div className="ic-settings-scroll">{children}</div>
        {(dirty || saving) && !guard.ended && <div className="ic-settings-bar" role="group" aria-label="Unsaved changes"
            data-held={held ? guard.held % 2 ? "odd" : "even" : undefined}>
            <div>
                {!held && <span>Careful, you have unsaved changes.</span>}
                <span role="alert">{held && (saving ? "Still saving. Wait a moment." : "Save or reset your changes first.")}</span>
            </div>
            <Button type="button" variant="secondary" disabled={saving} onClick={() => {
                // Before this button disappears. Discord would move the focus to
                // the window's close button.
                result.current?.focus();
                guard.release();
                onReset();
            }}>Reset</Button>
            <Button type="submit" disabled={saving || blocked}>{saving ? "Saving…" : "Save changes"}</Button>
        </div>}
    </form>;
}
