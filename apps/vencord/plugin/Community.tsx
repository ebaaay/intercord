import "./community.css";

import { Button } from "@components/Button";
import { openModal, ReactDOM, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { KeyboardEvent, MouseEvent } from "react";

import { createViewIds } from "./viewIds";
import { type Reads, useMemberReads } from "./memberReads";
import { setUnreadBadge } from "./unreadBadge";
import { trackLastChannel, useReadState } from "./readState";
import { GuildSidebar } from "./GuildSidebar";
import { GuildChannels } from "./GuildChannels";
import { ServerHeader } from "./ServerHeader";
import { api as Native, directoryLive, type OwnershipState } from "./api";
import type { MemberVisit } from "./Membership";
import type { Channel } from "./chat";
import { channelDraftKey, syncChannelDrafts, updateChannelDraft, type ChannelDrafts, type DraftAttachment } from "./draft";
import { keepDrafts, keptDrafts } from "./draftStore";
import { guardHeldKeys } from "./messageKeys";
import { focusView } from "./rowFocus";
import { createDirectoryRefresh, reconcileDirectory } from "./directoryRefresh";
import { createSpread } from "./liveSpread";
import { refreshWhenShown } from "./shownRefresh";
import { ChannelSettings } from "./ChannelSettings";
import type { Directory, OwnershipSummary, OwnershipView } from "./room";
import { Conversation } from "./Conversation";
import { VoiceConversation } from "./VoiceConversation";
import { ForumConversation } from "./ForumConversation";

interface Props {
    address: string;
    accountId: string;
    session?: MemberVisit;
    reads: Map<string, Reads>;
    sidebar: HTMLElement;
    onMenu: (event: MouseEvent) => void;
    onInvite: () => void;
}

// The recipient-facing view never carries candidate targets. The native bridge
// already removes them for non-owners; keep them out of this UI state as well.
export function ownershipSummary(state: OwnershipState | undefined): OwnershipSummary | undefined {
    return state && { owner: state.owner, revision: state.revision };
}

export function ownershipView(state: OwnershipState | undefined, memberId: string | undefined): OwnershipView | undefined {
    if (!state) return undefined;
    const summary = ownershipSummary(state);
    if (!summary) return undefined;
    return state.owner === memberId ? { ...summary, targets: state.targets } : summary;
}

async function loadDirectory(address: string, session?: MemberVisit) {
    try {
        const data = session ? await Native.community(address, session.visit) : await Native.community(address);
        if (data.memberId !== session?.memberId || session && (data.domain !== session.domain ||
            data.id !== session.id || data.origin !== session.origin || !data.members.some(m => m.id === session.memberId))) {
            session?.disconnect();
            throw new Error("Community session changed");
        }
        return data;
    } catch (error) {
        session?.check();
        throw error;
    }
}

function navigateChannels(event: KeyboardEvent<HTMLElement>) {
    const { key, currentTarget, target } = event;
    if (event.defaultPrevented || event.nativeEvent.isComposing || !["ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
    const items = Array.from(currentTarget.querySelectorAll<HTMLElement>('button, [role="button"]'));
    const position = items.indexOf(target as HTMLElement);
    if (position < 0) return;
    const next = key === "Home" ? 0 : key === "End" ? items.length - 1 : position + (key === "ArrowUp" ? -1 : 1);
    event.preventDefault();
    event.stopPropagation();
    items.at(next % items.length)?.focus();
}

function Session({ reads, address, accountId, session, sidebar, onMenu, onInvite }: Props) {
    const sessionOwnership = session?.ownership;
    const sessionMember = session?.memberId;
    const [attempt, retry] = useState(0);
    const [failed, setFailed] = useState(false);
    const [ownership, setOwnership] = useState<OwnershipView>();
    const ownershipGeneration = useRef(0);
    const [view, setView] = useState<ChannelDrafts & { source: Directory; server: Directory; channel?: Channel; }>();
    const attachmentReceipts = useMemo(() => new WeakMap<DraftAttachment, string>(), []);
    const source = view?.source;
    const server = view?.server;
    const channel = view?.channel;
    const visible = useRef(server);
    const ids = useMemo(createViewIds, [server?.origin, server?.id, server?.guildSnapshot?.id]);
    const read = useMemberReads(useReadState(session ? null : accountId, address, server), server, session);
    useLayoutEffect(() => {
        visible.current = server;
        if (!server) return;
        reads.set(address, read);
        return () => { reads.delete(address); };
    }, [reads, address, read, server]);
    const unread = [...read.unread ?? []].some(id => !read.muted.has(id));
    useLayoutEffect(() => {
        // The icon keeps the last known state after this view closes.
        if (server && read.loaded !== false) setUnreadBadge(accountId, address, unread);
    }, [accountId, address, server, read.loaded, unread]);
    const { opened, reload } = read;
    useLayoutEffect(() => {
        if (channel?.id) opened?.(channel.id);
    }, [opened, channel?.id]);
    useEffect(() => {
        if (!reload) return;
        // Covers a missed live notice, and a change made through another gateway.
        const timer = setInterval(() => { if (!document.hidden) reload(); }, 60_000);
        const stopShown = refreshWhenShown(reload);
        return () => {
            clearInterval(timer);
            stopShown();
        };
    }, [reload]);
    const reloadReads = useRef(reload);
    reloadReads.current = reload;
    const [expanded, setExpanded] = useState(() => window.innerWidth >= 1000);
    const refreshDirectory = useRef<() => void>(() => {});
    const spread = useMemo(createSpread, []);
    useEffect(() => spread.stop, []);
    const forumRefresh = useRef<(failedOnly?: boolean) => void>(() => {});
    const resumeDirectory = useRef<Directory | undefined>(undefined);
    const lastChannel = useRef<ReturnType<typeof trackLastChannel> | null>(null);

    // Outlives each directory, so that a new one neither restarts the wait nor drops a check.
    useEffect(() => refreshWhenShown(() => refreshDirectory.current()), []);

    // Permissions may change while the community is open. Refresh the directory
    // independently of history so a newly inaccessible channel can be removed.
    useEffect(() => {
        if (!source) return;
        // A local revoke changes the visible channels, not the lifetime of an in-flight poll.
        const { refresh: check, stop } = createDirectoryRefresh(source, () => loadDirectory(address, session), (next, started) => {
            if (!next) {
                session?.disconnect();
                setView(undefined);
                setFailed(true);
                return;
            }
            setView(current => {
                if (current?.source !== source) return current;
                const server = reconcileDirectory(started, current.server, next);
                return {
                    source: next, server,
                    channel: server.channels.find(c => c.id === current.channel?.id) ?? server.channels[0],
                    ...syncChannelDrafts(server.channels, current)
                };
            });
        }, () => document.hidden, resumeDirectory, () => visible.current ?? source);
        refreshDirectory.current = check;
        const timer = setInterval(check, 60_000);
        return () => {
            stop();
            clearInterval(timer);
        };
    }, [address, source, session]);

    useEffect(() => {
        const live = directoryLive;
        if (!source || !session || !live) return;
        const key = crypto.randomUUID();
        let stopped = false;
        const next = async () => {
            try {
                let notice = await live.watchDirectory(key, session.visit, source.origin, source.id, { reads: !!source.readState });
                while (!stopped && notice !== "closed" && notice !== "revoked") {
                    if (notice === "reads") {
                        reloadReads.current?.();
                        notice = await live.nextDirectoryUpdate(key);
                        continue;
                    }
                    if (notice !== "idle") {
                        spread.run(() => {
                            // The directory does not say who owns the community.
                            readOwnership(true);
                            refreshDirectory.current();
                        });
                    }
                    // Idle notices only retry a failed read. Others keep their pages.
                    forumRefresh.current(notice === "idle");
                    notice = await live.nextDirectoryUpdate(key);
                }
                if (!stopped && notice === "revoked") {
                    // Perhaps a kick. Nothing here will update the icon again.
                    setUnreadBadge(accountId, address, false);
                    session.disconnect();
                }
            } catch {
                // Polling remains active when the optional live catalog route is unavailable.
            }
        };
        void next();
        return () => {
            stopped = true;
            live.unwatchDirectory(key);
        };
    }, [source, session]);

    useEffect(() => {
        let stopped = false;
        const focus = session?.admissionFocus;
        setFailed(false);
        loadDirectory(address, session).then(data => {
            if (stopped) return;
            const open = (saved?: string) => {
                const initial = data.channels.find(c => c.id === saved) ?? data.channels.find(c => c.type === "text" && c.name === "general");
                const channel = initial ?? data.channels[0];
                if (session) focus?.expectChannel({ accountId, address, visit: session.visit, origin: data.origin, id: data.id }, channel);
                const drafts = session && keptDrafts({ accountId, address, origin: data.origin, id: data.id });
                setView({ source: data, server: data, channel, ...syncChannelDrafts(data.channels, drafts && { owners: new Map(), drafts }) });
            };
            if (session) return open();
            const key = `intercord:last-channel:${accountId}:${data.domain}:${data.id}`;
            lastChannel.current = trackLastChannel(key, open);
        }).catch(() => {
            if (!stopped) {
                focus?.cancel();
                setFailed(true);
            }
        });
        return () => {
            stopped = true;
            lastChannel.current?.stop();
            lastChannel.current = null;
        };
    }, [address, accountId, attempt, session]);

    // Keep unsent text whenever it changes, because a session can end at any time.
    const drafts = view?.drafts;
    useEffect(() => {
        if (session && server && drafts) keepDrafts({ accountId, address, origin: server.origin, id: server.id }, drafts);
    }, [session, server, drafts, accountId, address]);

    useLayoutEffect(() => guardHeldKeys(window), []);
    // As in Discord, choosing a channel continues in its message box. So does losing
    // the open one, unless the user is elsewhere.
    const chosen = useRef<string | undefined>(undefined);
    const shown = useRef<string | undefined>(undefined);
    const page = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const lost = !!shown.current && shown.current !== channel?.id && document.activeElement === document.body;
        shown.current = channel?.id;
        if (!lost && (!chosen.current || chosen.current !== channel?.id)) return;
        chosen.current = undefined;
        focusView(page.current);
    });

    useEffect(() => {
        if (!server || !channel) return;
        document.getElementById("ic-channel-" + channel.id)?.scrollIntoView({ block: "nearest" });
    }, [server, channel]);

    useEffect(() => {
        let stopped = false;
        const generation = ++ownershipGeneration.current;
        setOwnership(undefined);
        if (!sessionOwnership || !server) return;
        sessionOwnership().then(state => {
            const view = ownershipView(state, sessionMember);
            if (!stopped && generation === ownershipGeneration.current && view) setOwnership(view);
        }).catch(() => {});
        return () => { stopped = true; };
    }, [sessionOwnership, sessionMember, server]);

    function refreshOwnership() {
        setOwnership(undefined);
        if (server) readOwnership();
    }

    // Keeps the current view, so a live notice does not close an open panel.
    function readOwnership(background = false) {
        const generation = ++ownershipGeneration.current;
        if (!sessionOwnership) return;
        sessionOwnership(background).then(state => {
            const view = ownershipView(state, sessionMember);
            if (generation === ownershipGeneration.current && view) setOwnership(view);
        }).catch(() => {});
    }

    const draftKey = channel && channelDraftKey(channel);
    const owner = draftKey && view?.owners.get(draftKey);
    return <>
        {ReactDOM.createPortal(<GuildSidebar guildId={ids.guild} name={server?.name ?? address} onMenu={onMenu} onKeyDown={navigateChannels}
            header={<ServerHeader guildId={ids.guild} name={server?.name ?? address} description={server?.branding?.description}
                onMenu={onMenu} onInvite={onInvite}
                onManageChannels={session && ownership?.owner === sessionMember
                    ? () => openModal(props => <ChannelSettings modal={props} session={session} onSaved={() => refreshDirectory.current()} />)
                    : undefined} />}
            list={channel && server && <GuildChannels ids={ids} address={address} onInvite={onInvite} read={read}
                channels={server.channels} categories={server.categories} selected={channel.id} select={next => {
                    if (visible.current !== server) return;
                    setView(current => current?.server === server ? { ...current, channel: next } : current);
                    lastChannel.current?.choose(next.id);
                    chosen.current = next.id;
                }} />} />, sidebar)}
        <div className="ic-community" ref={page} onKeyDownCapture={event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
            const field = event.currentTarget.querySelector<HTMLInputElement>(".ic-search input");
            if (field) {
                event.preventDefault();
                event.stopPropagation();
                field.focus();
                field.select();
            }
        }
    }}>
            {view && server && channel && draftKey && owner ? channel.type === "forum"
                ? <ForumConversation key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                    forumRefresh,
                    ownership, ownershipChanged: refreshOwnership,
                    beginDelete: read.beginDelete,
                    revoked: session?.disconnect ?? (() => setView(current => {
                        if (!current || current.owners.get(draftKey) !== owner) return current;
                        const channels = current.server.channels.filter(c => c.id !== channel.id);
                        return {
                            source: current.source, server: { ...current.server, channels },
                            channel: current.channel?.id === channel.id ? channels[0] : current.channel,
                            ...syncChannelDrafts(channels, current)
                        };
                    }))
                }}
                    expanded={expanded} toggle={() => setExpanded(!expanded)}
                    restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                        accountId, address, visit: session.visit, origin: server.origin, id: server.id
                    }, channel, title))} />
                : channel.type === "voice"
                ? <VoiceConversation key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                    ownership, ownershipChanged: refreshOwnership,
                    beginDelete: read.beginDelete,
                    revoked: session?.disconnect ?? (() => setView(current => {
                        if (!current || current.owners.get(draftKey) !== owner) return current;
                        const channels = current.server.channels.filter(c => c.id !== channel.id);
                        return {
                            source: current.source, server: { ...current.server, channels },
                            channel: current.channel?.id === channel.id ? channels[0] : current.channel,
                            ...syncChannelDrafts(channels, current)
                        };
                    }))
                }} expanded={expanded} toggle={() => setExpanded(!expanded)}
                    restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                        accountId, address, visit: session.visit, origin: server.origin, id: server.id
                    }, channel, title))} />
                : <Conversation markRead={read.markRead} arrived={read.arrived} newAfter={read.newAfter} key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                ownership, ownershipChanged: refreshOwnership, attachmentReceipts,
                beginDelete: read.beginDelete,
                revoked: session?.disconnect ?? (() => setView(current => {
                    if (!current || current.owners.get(draftKey) !== owner) return current;
                    const channels = current.server.channels.filter(c => c.id !== channel.id);
                    return {
                        source: current.source, server: { ...current.server, channels },
                        channel: current.channel?.id === channel.id ? channels[0] : current.channel,
                        ...syncChannelDrafts(channels, current)
                    };
                }))
            }}
                expanded={expanded} toggle={() => setExpanded(!expanded)}
                restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                    accountId, address, visit: session.visit, origin: server.origin, id: server.id
                }, channel, title))}
                draft={view.drafts.get(draftKey) ?? { text: "" }}
                update={change => setView(current => {
                    if (!current || current.owners.get(draftKey) !== owner) return current;
                    const drafts = updateChannelDraft(current.drafts, draftKey, change);
                    return drafts === current.drafts ? current : { ...current, drafts };
                })} />
                : <div className="ic-loading" role="status">
                    {failed ? <>
                        <span>Couldn’t open <bdi>{address}</bdi>.</span>
                        <Button onClick={() => retry(i => i + 1)}>Retry</Button>
                    </> : server ? "No channels are available." : "Opening community…"}
                    {session && <Button variant="secondary" onClick={session.signOut}>Sign out</Button>}
                    {session && <Button variant="secondary" onClick={session.leave}>Leave community</Button>}
                </div>}
        </div>
    </>;
}

export function Community(props: Props) {
    return <Session key={props.session?.visit ?? props.accountId + ":" + props.address} {...props} />;
}
