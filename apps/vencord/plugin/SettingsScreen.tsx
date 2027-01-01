// The server settings: one window with a list of sections. To add a section:
// 1. Write its page as a component that takes SettingsPageProps. Read what it
//    needs from the host when it opens, and keep the edits in its own state.
//    CommunityOverview.tsx is an example. SettingsParts.tsx has the pieces.
// 2. Put it in a <SettingsForm>. The window then neither closes nor changes the
//    section while something is unsaved, and the save bar stays in view.
// 3. Tell results with useSettingsStatus(). Keep the edits when a save fails.
// 4. Add it to settingsSections.ts with the right that it needs. Hiding a
//    section permits nothing: the host checks every request.
import { Paragraph } from "@components/Paragraph";
import type { RenderModalProps } from "@vencord/discord-types";
import { Modal, openModal, useEffect, useMemo, useRef, useState } from "@webpack/common";

import { CommunityIcon } from "./CommunityIcon";
import type { EmojiList } from "./emojiList";
import type { MemberVisit } from "./Membership";
import type { OnboardingState } from "./onboardingState";
import type { Directory } from "./room";
import type { SettingsTarget } from "./SettingsParts";
import { settingsSections } from "./settingsSections";

// One open community. The window lives outside its view, so it listens here.
export interface SettingsSource {
    session: MemberVisit;
    address?: string;
    current: () => Directory;
    ended: () => boolean;
    subscribe: (changed: () => void) => () => void;
    refresh: () => void;
    // The custom emoji and the pictures of role icons. Only on hosts with one of them.
    expressions: () => EmojiList | undefined;
    // Only on hosts with onboarding.
    onboarding: () => OnboardingState | undefined;
    // This member made a channel.
    created: (id: string) => void;
}

export function createSettingsSource(session: MemberVisit, server: Directory, refresh: () => void, address?: string, expressions: SettingsSource["expressions"] = () => undefined,
    onboarding: SettingsSource["onboarding"] = () => undefined, created: SettingsSource["created"] = () => {}) {
    const listeners = new Set<() => void>();
    let current = server;
    let ended = false;
    return {
        session, address, refresh, expressions, onboarding, created, current: () => current, ended: () => ended,
        subscribe(changed: () => void) {
            listeners.add(changed);
            return () => { listeners.delete(changed); };
        },
        update(next: Directory) {
            if (next === current) return;
            current = next;
            for (const changed of listeners) changed();
        },
        end() {
            ended = true;
            for (const changed of listeners) changed();
        }
    };
}

function sectionsFor(server: Directory) {
    return settingsSections.filter(section => section.offered(server));
}

// The open communities whose settings this member may use, by address. The
// server menu asks here, because the sidebar opens it for any community.
const sources = new Map<string, SettingsSource>();

export function offerSettings(address: string, source: SettingsSource) {
    sources.set(address, source);
    return () => { if (sources.get(address) === source) sources.delete(address); };
}

export function settingsFor(address: string) {
    const source = sources.get(address);
    return source && sectionsFor(source.current()).length ? () => openSettings(source) : undefined;
}

// The people of an open community, for the dialogs outside its screen.
export function membersAt(address: string) {
    return sources.get(address)?.current().members ?? [];
}

// The owner cannot leave. Until the community has said who that is, nobody is offered to.
export function mayLeave(address: string) {
    const source = sources.get(address);
    return !!source && !source.ended() && source.current().ownerId !== source.session.memberId;
}

interface ScreenProps {
    modal: RenderModalProps;
    source: SettingsSource;
    section?: string;
    target?: SettingsTarget;
    // Tells the caller how to answer Escape and a click outside.
    onLeave: (leave: () => void) => void;
}

export function SettingsScreen({ modal, source, section, target, onLeave }: ScreenProps) {
    const [server, setServer] = useState(source.current);
    const [ended, setEnded] = useState(source.ended);
    const [selected, select] = useState(() => section ?? sectionsFor(source.current())[0]?.id);
    // Only for the first visit. Someone who comes back starts at the beginning.
    const [goal, setGoal] = useState(target);
    const [held, setHeld] = useState(0);
    const state = useRef({ dirty: false, busy: false, stay: false, closes: false });
    useEffect(() => {
        const update = () => {
            setServer(source.current());
            setEnded(source.ended());
        };
        update();
        return source.subscribe(update);
    }, [source]);

    const sections = sectionsFor(server);
    const { dirty, busy, stay, closes } = state.current;
    const kept = dirty && !closes || busy || stay || ended;
    const chosen = settingsSections.find(entry => entry.id === selected);
    const revoked = chosen?.closeOnRevoke && !sections.includes(chosen);
    const open = chosen && (sections.includes(chosen) || kept && !revoked) ? chosen : sections[0];
    useEffect(() => {
        if (revoked) { select(open?.id); setHeld(0); setGoal(undefined); }
    }, [revoked, open]);
    const guard = useMemo(() => ({
        report: (dirty: boolean, busy = false, stay = false, closes = false) => { state.current = { dirty, busy, stay, closes }; },
        release: () => setHeld(0),
        leave(go: () => void) {
            if (!source.ended() && (state.current.dirty || state.current.busy)) return setHeld(count => count + 1);
            go();
        }
    }), [source]);
    const { leave } = guard;
    const close = () => leave(modal.onClose);
    onLeave(close);

    const Page = open?.page;
    return <Modal {...modal} size="lg" onClose={close} title="Server settings" subtitle={<>{source.address && <CommunityIcon address={source.address} name={server.name} host={server} />} <bdi>{server.name}</bdi></>}>
        {ended && <Paragraph role="alert" className="ic-settings-ended">
            Your session here has ended, so nothing more can be saved. Copy what you want to keep, then sign in again.
        </Paragraph>}
        {Page ? <div className="ic-settings-screen">
            {(sections.length > 1 || !sections.includes(open)) && <nav aria-label="Settings sections">
                {sections.map(({ id, label }) => <button key={id} type="button" aria-current={id === open.id ? "page" : undefined}
                    onClick={() => id !== open.id && leave(() => {
                        setHeld(0);
                        setGoal(undefined);
                        select(id);
                    })}>{label}</button>)}
            </nav>}
            <Page key={open.id} session={source.session} source={source} server={server}
                guard={{ ...guard, held, ended, revoked: !sections.includes(open) }} onSaved={source.refresh}
                onRevoked={() => { source.refresh(); close(); }} target={open.id === section ? goal : undefined} />
        </div> : <Paragraph role="status">You can no longer change these settings.</Paragraph>}
    </Modal>;
}

export function openSettings(source: SettingsSource, section?: string, target?: SettingsTarget) {
    let leave = () => {};
    openModal(modal => <SettingsScreen modal={modal} source={source} section={section} target={target} onLeave={next => { leave = next; }} />,
        // Escape and a click outside. Without this, they would drop the changes.
        { onCloseRequest: () => leave() });
}
