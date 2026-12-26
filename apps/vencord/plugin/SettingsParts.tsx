// What every page of the server settings shares. SettingsScreen.tsx says how to
// add a page.
import { Button } from "@components/Button";
import { useEffect, useRef, useState } from "@webpack/common";
import type { ComponentType, FormEvent, ReactNode } from "react";

import type { MemberVisit } from "./Membership";
import type { Directory } from "./room";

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
        // often gone afterwards.
        tell: (text: string, urgent = false) => setStatus(current => ({ text, urgent, focus: current.focus + 1 })),
        // Something that is still going on.
        note: (text?: string) => setStatus(current => ({ ...current, text, urgent: false }))
    };
}

// Always rendered, also when empty: a screen reader announces only what changes
// in a region that it already knows, and only a visible element takes the focus.
function StatusBox({ text, urgent, focus }: Status) {
    const node = useRef<HTMLDivElement>(null);
    useEffect(() => { if (focus) node.current?.focus(); }, [focus]);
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
    guard.report(dirty, saving, stay);
    const held = guard.held > 0;
    function submit(event: FormEvent) {
        event.preventDefault();
        if (!dirty || saving || blocked || guard.ended) return;
        guard.release();
        onSave();
    }
    return <form className="ic-settings" onSubmit={submit} aria-busy={saving}>
        <StatusBox {...status} />
        <div className="ic-settings-scroll">{children}</div>
        {(dirty || saving) && !guard.ended && <div className="ic-settings-bar" role="group" aria-label="Unsaved changes"
            data-held={held ? guard.held % 2 ? "odd" : "even" : undefined}>
            <div>
                {!held && <span>Careful, you have unsaved changes.</span>}
                <span role="alert">{held && (saving ? "Still saving. Wait a moment." : "Save or reset your changes first.")}</span>
            </div>
            <Button type="button" variant="secondary" disabled={saving} onClick={() => {
                guard.release();
                onReset();
            }}>Reset</Button>
            <Button type="submit" disabled={saving || blocked}>{saving ? "Saving…" : "Save changes"}</Button>
        </div>}
    </form>;
}
