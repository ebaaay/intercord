import "./community.css";

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { ReactDOM, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { KeyboardEvent, MouseEvent } from "react";

import { createViewIds } from "./viewIds";
import { type Reads, useMemberReads } from "./memberReads";
import { setUnreadBadge } from "./unreadBadge";
import { trackLastChannel, unattended, useReadState } from "./readState";
import { GuildSidebar } from "./GuildSidebar";
import { JoiningQuestions } from "./JoiningQuestions";
import { GuildChannels } from "./GuildChannels";
import { answerText, browseTitle, ChannelsAndRoles } from "./ChannelsAndRoles";
import { createOnboardingState, follow, joiningQuestions, keepStarted, listedChannels, type OnboardingView, startedAnswers, waiting, withAnswers, wishesNow } from "./onboardingState";
import { PageTitle } from "./PageTitle";
import { ServerHeader } from "./ServerHeader";
import { offerModeration } from "./ModerationMenu";
import { offerOwnership } from "./Ownership";
import { createSettingsSource, offerSettings, openSettings } from "./SettingsScreen";
import { leaveServer } from "./discordText";
import { api as Native, directoryLive, forum as ForumApi, type OwnershipState, webLive } from "./api";
import type { MemberVisit } from "./Membership";
import type { Channel } from "./chat";
import { createMentionAlerts } from "./mentionAlert";
import { closeReadAlerts, mayAlert, showMention } from "./mentionNotice";
import { mentionNames } from "./mentions";
import { heard, listed, type NewThreads, only } from "./threadNews";
import { forumMemberName } from "./memberProfile";
import { messageNumber } from "./membershipReadState";
import { subscribePlaces, takeChannel } from "./openPlace";
import { channelDraftKey, syncChannelDrafts, updateChannelDraft, type ChannelDrafts, type DraftAttachment, type DraftChange } from "./draft";
import { keepDrafts, keptDrafts } from "./draftStore";
import { guardHeldKeys, scrollPage } from "./messageKeys";
import { focusView } from "./rowFocus";
import { createDirectoryRefresh, reconcileDirectory, withNewest } from "./directoryRefresh";
import { createDirectoryTimer } from "./directoryTimer";
import { offerRoleIcons } from "./RoleIcon";
import { useBanner } from "./useBanner";
import type { Pictures } from "./expressionPictures";
import { createEmojiList, type EmojiView, type StickerView } from "./emojiList";
import { createSpread } from "./liveSpread";
import { iconSource, rememberIcon } from "./CommunityIcon";
import { refreshWhenShown } from "./shownRefresh";
import { useTimeoutEnd } from "./TimeoutNotice";
import { voice } from "./voice";
import { inChannel, joinVoice } from "./voiceJoin";
import { onReturnToCall, takeReturn } from "./voiceReturn";
import type { Directory, OwnershipSummary, OwnershipView } from "./room";
import { TextChannel } from "./TextChannel";
import { StageConversation } from "./StageConversation";
import { hasCalls, nameMark } from "./stageScreen";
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
        await session?.check();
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

const stageRights = ({ canRequestToSpeak, canModerateStage }: Channel) => ({ canAsk: !!canRequestToSpeak, canModerate: !!canModerateStage });

function Session({ reads, address, accountId, session, sidebar, onMenu, onInvite }: Props) {
    const sessionOwnership = session?.ownership;
    const sessionMember = session?.memberId;
    const [attempt, retry] = useState(0);
    const [failed, setFailed] = useState(false);
    const [ownership, setOwnership] = useState<OwnershipView>();
    // The menu of a member opens outside this view and reads these.
    const shownOwnership = useRef(ownership);
    shownOwnership.current = ownership;
    const agreed = useRef(-1);
    const ownershipGeneration = useRef(0);
    const [view, setView] = useState<ChannelDrafts & { source: Directory; server: Directory; channel?: Channel; }>();
    const avatarReceipts = useMemo(() => new Set<string>(), []);
    useLayoutEffect(() => () => avatarReceipts.clear(), [avatarReceipts]);
    const attachmentReceipts = useMemo(() => new WeakMap<DraftAttachment, string>(), []);
    const source = view?.source;
    const server = view?.server;
    const channel = view?.channel;
    useLayoutEffect(() => { if (source) void rememberIcon(accountId, address, source); }, [accountId, address, source]);
    const publicWeb = !session && server?.liveDelivery?.publicStream === 1 ? webLive : undefined;
    const publicHistory = publicWeb && channel && channel.type !== "forum" && !hasCalls(channel.type);
    const visible = useRef(server);
    const ids = useMemo(createViewIds, [server?.origin, server?.id, server?.guildSnapshot?.id]);
    const refreshDirectory = useRef<() => void | Promise<void>>(() => {});
    const directoryTimer = useMemo(() => createDirectoryTimer(() => refreshDirectory.current()), []);
    // Another device read a message that this directory doesn't have yet. The
    // timer asks at most once a minute, however fast the other device reads.
    const read = useMemberReads(useReadState(session ? null : accountId, address, server), server, session,
        () => directoryTimer.notice("activity"));
    useLayoutEffect(() => {
        visible.current = server;
        if (!server) return;
        reads.set(address, read);
        return () => { reads.delete(address); };
    }, [reads, address, read, server]);
    // The list and its pictures go with this visit. Messages do not wait for either.
    const [emoji, setEmoji] = useState<EmojiView>();
    const [stickers, setStickers] = useState<StickerView>();
    const emojiList = useRef<ReturnType<typeof createEmojiList> | undefined>(undefined);
    // Draws the rows again, which find the pictures by the community's IDs.
    const [pictures, setPictures] = useState<Pictures>();
    const emojiGuild = server?.expressions?.guildId, hasEmoji = !!server?.expressions?.emoji, hasStickers = !!server?.expressions?.stickers;
    useLayoutEffect(() => {
        if (!session || !emojiGuild) return;
        const list = emojiList.current = createEmojiList(session, emojiGuild, hasEmoji, hasStickers);
        offerRoleIcons(ids, list.view().pictures);
        setPictures(list.view().pictures);
        if (hasEmoji) {
            setEmoji(list.view());
            list.subscribe(setEmoji);
        }
        if (list.stickers) {
            setStickers(list.stickers.view());
            list.stickers.subscribe(setStickers);
        }
        void list.refresh();
        return () => {
            list.stop();
            emojiList.current = undefined;
            setEmoji(undefined);
            setStickers(undefined);
            setPictures(undefined);
        };
    }, [session, emojiGuild, hasEmoji, hasStickers, ids]);
    const shownBanner = useBanner(pictures, server?.expressions?.banner && server.banner);
    const bannerMoves = useRef<(top: number) => void>(() => {});
    const moveBanner = useMemo(() => (top: number) => bannerMoves.current(top), []);
    // What the member answered decides what the channel list shows, and nothing else.
    const [onboarding, setOnboarding] = useState<OnboardingView>();
    const onboardingState = useRef<ReturnType<typeof createOnboardingState> | undefined>(undefined);
    const onboardingGuild = session && server?.onboarding?.guildId;
    useLayoutEffect(() => {
        if (!session || !onboardingGuild) return;
        const state = onboardingState.current = createOnboardingState(session, onboardingGuild);
        setOnboarding(state.view());
        state.subscribe(setOnboarding);
        return () => {
            state.stop();
            onboardingState.current = undefined;
            setOnboarding(undefined);
        };
    }, [session, onboardingGuild]);
    // Also for a channel that appeared or went without a live notice.
    const channelKey = onboardingGuild && server?.channels.map(({ id }) => id).join();
    useEffect(() => { if (channelKey !== undefined) void onboardingState.current?.refresh(); }, [onboardingGuild, channelKey]);
    const settled = !onboardingGuild || !!onboarding?.settled;
    const inSidebar = useMemo(() => server && listedChannels(server.channels, onboarding), [server?.channels, onboarding]);
    const listedNow = useRef(inSidebar);
    listedNow.current = inSidebar;
    const inList = (channels: Channel[]) => channels.find(({ id }) => listedNow.current?.has(id)) ?? channels[0];
    const offersBrowse = !!onboarding?.own?.enabled;
    const [browsing, setBrowsing] = useState(false);
    // Whether somebody chose the open channel. Otherwise it has to be one of the list.
    const picked = useRef(false);
    // Whoever leaves the questions after joining finds them again above the channels.
    // Undecided until they are there, which can be after the community has opened.
    const [left, setLeft] = useState<boolean>();
    const waits = waiting(onboarding);
    const asking = waits && !(left ?? (picked.current || leftBefore()));
    useLayoutEffect(() => {
        if (!waits) setLeft(left => left || undefined);
        else if (left === undefined && asking) setLeft(false);
        else if (left === undefined) leaveQuestions(true);
    }, [waits]);
    // A required question is asked again in each visit, and once in each.
    function leftBefore() {
        const visit = startedAnswers({ accountId, address })?.left;
        return !!visit && (visit === session?.visit || !joiningQuestions(onboarding!).some(({ required }) => required));
    }
    const browsed = browsing && offersBrowse && !asking;
    // Somebody asked for the open channel, as with a click on an alert. The questions can wait.
    const wanted = useRef(false);
    function leaveForChannel() {
        wanted.current = true;
        leaveQuestions(true);
    }
    // Whoever uses the open channel has chosen it as well. An open thread keeps its
    // text, and a message that is being edited its own, only while the channel is there.
    const used = () => { if (!asking) picked.current = true; };
    function leaveQuestions(away: boolean) {
        const { chosen, step } = startedAnswers({ accountId, address }) ?? { chosen: [], step: 0 };
        keepStarted({ accountId, address }, { chosen, step, left: away ? session?.visit : undefined });
        setLeft(away);
        if (!away) picked.current = false;
        setBrowsing(false);
    }
    // Afterwards the member is in a channel of their list, whoever answered and where.
    const wasAsking = useRef(false);
    useLayoutEffect(() => {
        if (wasAsking.current && !asking) setView(current => {
            if (!current?.channel) return current;
            const channel = !wanted.current && listedNow.current && !listedNow.current.has(current.channel.id) ? inList(current.server.channels) : current.channel;
            chosen.current = channel.id;
            return channel === current.channel ? { ...current } : { ...current, channel };
        });
        wasAsking.current = asking;
        if (asking) wanted.current = false;
        if (onboarding?.own && !onboarding.own.pending) keepStarted({ accountId, address });
    }, [asking, onboarding?.own?.pending]);
    const placed = useRef(false);
    useLayoutEffect(() => {
        if (!onboarding?.settled || placed.current) return;
        placed.current = true;
        if (!picked.current) setView(current => current?.channel && listedNow.current && !listedNow.current.has(current.channel.id)
            ? { ...current, channel: inList(current.server.channels) } : current);
    }, [onboarding?.settled]);
    // Without a question there is nothing to ask, and the community learns that once.
    const asked = useRef(false);
    useEffect(() => {
        if (asked.current || !onboarding?.own?.pending || joiningQuestions(onboarding).length) return;
        asked.current = true;
        void onboardingState.current?.answer((_setup, own) => own);
    }, [onboarding]);
    // As in Discord, whoever makes a channel has it in their list.
    const made = useRef(new Set<string>());
    useEffect(() => {
        // The first answer ends the questions, so a new channel waits for it.
        if (!server || !onboarding?.own || waiting(onboarding)) return;
        for (const { id, number } of server.channels) {
            if (!made.current.delete(id) || number === undefined || !inSidebar || inSidebar.has(id)) continue;
            void onboardingState.current?.answer((setup, own) => follow(setup, wishesNow(own), [number], true, server.channels.flatMap(channel => channel.number ?? [])));
        }
    }, [server, onboarding, inSidebar]);
    // As in Discord, only a mention tells of a channel outside the list.
    const unread = read.loaded === true && [...read.unread].some(id => !read.muted.has(id) && (!inSidebar || inSidebar.has(id)));
    // Also those in muted channels, as in Discord.
    const mentions = read.mentions?.values().reduce((sum, count) => sum + count, 0) ?? 0;
    useLayoutEffect(() => {
        // The icon keeps the last known state after this view closes.
        if (server && read.loaded !== false) setUnreadBadge(accountId, address, unread, ...mentions ? [mentions] : []);
    }, [accountId, address, server, read.loaded, unread, mentions]);
    useLayoutEffect(() => {
        if (server && read.isRead) closeReadAlerts(accountId, address, read.isRead);
    }, [accountId, address, server, read]);
    const covered = useRef(false);
    const leaveThread = useRef(() => {});
    const [threadNews, setThreadNews] = useState<NewThreads>(() => new Map());
    // A mark goes with its channel.
    useEffect(() => {
        if (server) setThreadNews(news => only(news, (_id, channel) => server.channels.some(({ id }) => id === channel)));
    }, [server?.channels]);
    // Nobody tells a member that they were removed, so a marked channel is asked again now and then.
    const checkThreads = useRef<() => void>(() => {});
    const checked = useRef(new Map<string, number>());
    checkThreads.current = () => {
        const due = [...new Set(threadNews.values())].find(id => performance.now() - (checked.current.get(id) ?? -Infinity) >= 60_000);
        if (!due || !session || !server?.privateThreads || document.hidden) return;
        checked.current.set(due, performance.now());
        const before = threadNews;
        ForumApi?.forumList(address, server.origin, server.id, due, session.visit, { visibility: "private", limit: 50 }).then(result => {
            const ids = typeof result === "object" && "threads" in result ? result.threads.map(({ thread }) => thread.id) : result === "revoked" ? [] : undefined;
            // News that came meanwhile may be newer than this list.
            if (ids) setThreadNews(news => only(news, id => !before.has(id) || listed(before, due, ids).has(id)));
        }).catch(() => {});
    };
    // Nobody sees the channel behind another page.
    const visibleChannel = browsed || asking ? undefined : channel;
    const now = useRef({ read, channel: visibleChannel, asking });
    now.current = { read, channel: visibleChannel, asking };
    const alerts = useMemo(() => session && createMentionAlerts({
        async read(id) {
            const server = visible.current;
            const result = server && await Native.history(address, server.origin, server.id, id, session.visit);
            return typeof result === "object" && !Array.isArray(result) ? result.messages : undefined;
        },
        room(id) {
            const server = visible.current;
            return server?.memberMentionCounts && server.channels.some(channel => channel.id === id)
                ? { names: mentionNames(server, session.memberId, emojiList.current?.view()), muted: now.current.read.muted.has(id) } : undefined;
        },
        open: id => now.current.channel?.id === id && !covered.current,
        hidden: () => document.hidden,
        allowed: mayAlert,
        attended: id => now.current.channel?.id === id && !covered.current && !unattended(),
        isRead: (id, number) => now.current.read.isRead?.(id, number) ?? false,
        counted(id, newest, numbers) {
            setView(current => {
                const server = current && withNewest(current.server, [[id, newest]]);
                return server === current?.server ? current : { ...current!, server: server! };
            });
            now.current.read.mentioned?.(id, numbers);
        },
        show(id, message) {
            const server = visible.current, channel = server?.channels.find(channel => channel.id === id);
            if (!server || !channel) return;
            showMention({
                accountId, address, community: server.name, channel, message, number: messageNumber(message.id)!,
                author: { name: forumMemberName(server.members, message.authorId), discordId: server.members.find(({ id }) => id === message.authorId)?.discordId },
                names: mentionNames(server, session.memberId, emojiList.current?.view()), icon: iconSource(accountId, address, server)
            });
        }
    }), [accountId, address, session]);
    useEffect(() => alerts?.stop, [alerts]);
    useLayoutEffect(() => {
        for (const { id, latestMessageId } of server?.channels ?? []) alerts?.known(id, latestMessageId);
    }, [alerts, server?.channels]);
    const { opened, reload } = read;
    useLayoutEffect(() => {
        if (visibleChannel?.id) opened?.(visibleChannel.id);
    }, [opened, visibleChannel?.id]);
    useEffect(() => {
        if (!reload) return;
        // Covers a missed live notice, and a change made through another gateway.
        const timer = setInterval(() => { if (!document.hidden) reload(); }, 60_000);
        return () => { clearInterval(timer); };
    }, [reload]);
    const reloadReads = useRef(reload);
    reloadReads.current = reload;
    const [expanded, setExpanded] = useState(() => window.innerWidth >= 1000);
    const spread = useMemo(createSpread, []);
    useEffect(() => spread.stop, []);
    const forumRefresh = useRef<(idle?: boolean) => void>(() => {});
    const messageRefresh = useRef<() => void>(() => {});
    const [liveKey, setLiveKey] = useState<string>();
    const resumeDirectory = useRef<Directory | undefined>(undefined);
    const lastChannel = useRef<ReturnType<typeof trackLastChannel> | null>(null);

    // The lists come after the directory. Read at once, they would hold up a change of
    // rights on its way to the screen.
    async function readAgain() {
        await refreshDirectory.current();
        void emojiList.current?.refresh();
        void onboardingState.current?.refresh();
    }

    useTimeoutEnd(server?.timedOutUntil, () => refreshDirectory.current());
    // Outlives each directory, so that a new one neither restarts the wait nor drops a check.
    useEffect(() => {
        if (publicWeb) return;
        return refreshWhenShown(() => {
            void readAgain();
            reloadReads.current?.();
        });
    }, [publicWeb]);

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
                    channel: server.channels.find(c => c.id === current.channel?.id) ?? inList(server.channels),
                    ...syncChannelDrafts(server.channels, current)
                };
            });
        }, () => document.hidden, resumeDirectory, () => visible.current ?? source,
        // A 404 can have told the picture of a later one. If the earlier one is back, only this read says so.
        same => { void rememberIcon(accountId, address, same, false); });
        refreshDirectory.current = check;
        return stop;
    }, [accountId, address, source, session]);

    const origin = source?.origin;
    const communityId = source?.id;
    useEffect(() => {
        if (origin === undefined || communityId === undefined) return;
        directoryTimer.pace(false);
        return directoryTimer.stop;
    }, [address, origin, communityId, session, directoryTimer]);

    // Empty communities still need notices about their public channel list.
    useEffect(() => {
        if (!origin || !publicWeb || publicHistory) return;
        const stop = publicWeb(origin, "catalog", notice => {
            directoryTimer.pace(notice !== "offline");
            if (notice === "catalog" || notice === "activity") directoryTimer.notice(notice);
            else if (!document.hidden) refreshDirectory.current();
        });
        return () => {
            stop?.();
            directoryTimer.pace(false);
        };
    }, [origin, publicWeb, publicHistory, directoryTimer]);

    // One socket for the whole visit. Opening it again after each new directory
    // would read the directory a second time.
    const followReads = !!source?.readState;
    const followUnread = !!source?.unreadNotices;
    const followMentions = !!source?.memberMentionCounts;
    const followTyping = !!source?.memberTyping;
    const followThreads = !!source?.privateThreadNotices;
    useEffect(() => {
        const live = directoryLive;
        if (origin === undefined || communityId === undefined || !session || !live) return;
        const key = crypto.randomUUID();
        let stopped = false;
        let again: ReturnType<typeof setTimeout>;
        let pause = 2000;
        const next = async () => {
            try {
                const first = followReads || followTyping || followThreads
                    ? live.watchDirectory(key, session.visit, origin, communityId, {
                        ...followReads && { reads: true }, ...followUnread && { unread: true }, ...followUnread && followMentions && { mentions: true }, ...followTyping && { typing: true }, ...followThreads && { threads: true }
                    })
                    : live.watchDirectory(key, session.visit, origin, communityId);
                // The open channel asks for its notices on this same socket.
                setLiveKey(key);
                let notice = await first;
                let healthy = false;
                while (!stopped && notice !== "closed" && notice !== "revoked") {
                    pause = 2000;
                    if (notice === "reads") {
                        reloadReads.current?.();
                        notice = await live.nextDirectoryUpdate(key);
                        continue;
                    }
                    if (typeof notice === "object" && "unread" in notice) {
                        const { unread } = notice;
                        setView(current => {
                            const server = current && withNewest(current.server, unread);
                            return server === current?.server ? current : { ...current!, server: server! };
                        });
                        for (const [id, message, count] of unread) alerts?.announced(id, message, count);
                        notice = await live.nextDirectoryUpdate(key);
                        continue;
                    }
                    if (typeof notice === "object") {
                        const { threads } = notice;
                        setThreadNews(news => heard(news, { threads }));
                        notice = await live.nextDirectoryUpdate(key);
                        continue;
                    }
                    const refresh = notice !== "idle" && (notice !== "offline" || healthy);
                    healthy = notice !== "offline";
                    if (!healthy) alerts?.interrupted();
                    directoryTimer.pace(healthy);
                    if (refresh) {
                        spread.run(() => {
                            // The directory does not say who owns the community.
                            readOwnership(true);
                            void readAgain();
                            messageRefresh.current();
                        });
                    }
                    // An idle notice comes after about 20 quiet seconds.
                    forumRefresh.current(notice === "idle");
                    if (notice === "idle") checkThreads.current();
                    notice = await live.nextDirectoryUpdate(key);
                }
                if (notice === "revoked") {
                    if (!stopped) directoryTimer.stop();
                    // The notice says no more than this. An ordinary request learns why.
                    if (!stopped) await loadDirectory(address, session).catch(() => {});
                    if (!stopped) {
                        setUnreadBadge(accountId, address, false);
                        session.disconnect();
                    }
                    return;
                }
            } catch {
                // Polling continues while there is no live route.
            }
            if (stopped) return;
            directoryTimer.pace(false);
            alerts?.interrupted();
            // The open channel's notices ended with it. It asks again on the new one.
            setLiveKey(undefined);
            // The native side ends a watch that nobody asked about for a minute,
            // as after sleep. The first notice of a new one reads what was missed.
            again = setTimeout(next, pause);
            pause = Math.min(pause * 2, 60_000);
        };
        void next();
        return () => {
            stopped = true;
            clearTimeout(again);
            setLiveKey(current => current === key ? undefined : current);
            live.unwatchDirectory(key);
        };
    }, [address, origin, communityId, session, directoryTimer, followReads, followUnread, followMentions, followTyping, followThreads, accountId, alerts]);

    // The sign-in screens, the leave dialog and the sidebar still have the name
    // from the start of the visit.
    const name = server?.name;
    useEffect(() => { if (name !== undefined) session?.renamed(name); }, [session, name]);

    // The server menu and an open settings window get the newest directory here.
    const settings = useRef<ReturnType<typeof createSettingsSource> | undefined>(undefined);
    useEffect(() => { if (server) settings.current?.update(server); }, [server]);
    const loaded = !!server;
    useEffect(() => {
        if (!session || !visible.current) return;
        const source = settings.current = createSettingsSource(session, visible.current, () => refreshDirectory.current(), address, () => emojiList.current, () => onboardingState.current, id => { made.current.add(id); });
        const withdraw = [offerSettings(address, source), offerModeration(ids, source), offerOwnership(ids, {
            source, agreed, current: () => shownOwnership.current,
            changed() {
                setOwnership(undefined);
                readOwnership();
            }
        })];
        return () => {
            for (const stop of withdraw) stop();
            source.end();
        };
    }, [session, address, ids, loaded]);

    useEffect(() => {
        let stopped = false;
        const focus = session?.admissionFocus;
        setFailed(false);
        loadDirectory(address, session).then(data => {
            if (stopped) return;
            const open = (saved?: string) => {
                const called = takeReturn(address);
                if (called) picked.current = true;
                const initial = data.channels.find(c => c.id === called) ?? data.channels.find(c => c.id === saved) ?? data.channels.find(c => c.type === "text" && c.name === "general");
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

    // Not on every directory: that would undo the user's own scrolling.
    const channelId = channel?.id;
    useEffect(() => {
        if (channelId) document.getElementById("ic-channel-" + channelId)?.scrollIntoView({ block: "nearest" });
    }, [channelId]);

    // Somebody clicked an alert, in this view or before it opened.
    useEffect(() => {
        if (!loaded) return;
        const go = () => {
            const id = takeChannel(accountId, address), next = visible.current?.channels.find(channel => channel.id === id);
            if (!next) return;
            chosen.current = next.id;
            picked.current = true;
            setBrowsing(false);
            if (now.current.asking) leaveForChannel();
            // The alert was about a message of the channel, which its thread covers.
            if (next.id === now.current.channel?.id) leaveThread.current();
            setView(current => current && { ...current, channel: current.server.channels.find(({ id }) => id === next.id) ?? current.channel });
        };
        go();
        return subscribePlaces(go);
    }, [accountId, address, loaded]);

    // A live notice reads the ownership too. Without the socket, a directory with
    // another owner does.
    const ownerId = server?.ownerId;
    useEffect(() => {
        let stopped = false;
        const generation = ++ownershipGeneration.current;
        setOwnership(undefined);
        if (!sessionOwnership || !loaded) return;
        sessionOwnership().then(state => {
            const view = ownershipView(state, sessionMember);
            if (!stopped && generation === ownershipGeneration.current && view) setOwnership(view);
        }).catch(() => {});
        return () => { stopped = true; };
    }, [sessionOwnership, sessionMember, loaded, ownerId]);

    // Keeps the current view, so a live notice does not close an open panel.
    function readOwnership(background = false) {
        const generation = ++ownershipGeneration.current;
        if (!sessionOwnership) return;
        sessionOwnership(background).then(state => {
            const view = ownershipView(state, sessionMember);
            if (generation === ownershipGeneration.current && view) setOwnership(view);
        }).catch(() => {});
    }

    // The panel of a running call leads back to its channel.
    useEffect(() => onReturnToCall(target => {
        const next = target.address === address && visible.current?.channels.find(c => c.id === target.channelId);
        if (!next) return;
        takeReturn(address);
        chosen.current = next.id;
        picked.current = true;
        setBrowsing(false);
        if (now.current.asking) leaveForChannel();
        setView(current => current && { ...current, channel: current.server.channels.find(c => c.id === next.id) ?? current.channel });
    }), [address]);

    const offersVoice = !!server?.voiceChat;
    useEffect(() => {
        if (loaded && !offersVoice) voice?.leaveIf(place => place.accountId === accountId && place.address === address);
    }, [loaded, offersVoice, accountId, address]);
    const channels = server?.channels;
    useEffect(() => {
        if (!loaded || !channels) return;
        voice?.setCanStream(place => place.accountId === accountId && place.address === address
            ? !!channels.find(({ id }) => id === place.channelId)?.canStream : undefined);
        voice?.setStage(place => {
            const stage = place.accountId === accountId && place.address === address && channels.find(({ id }) => id === place.channelId);
            return stage ? stageRights(stage) : undefined;
        });
    }, [loaded, channels, accountId, address]);
    const CallConversation = channel?.type === "stage" ? StageConversation : VoiceConversation;
    // Only for a click, because it opens the microphone.
    function joinChannel(next: Channel) {
        if (!session || !server?.voiceChat || !hasCalls(next.type) || !next.canConnect || next.type === "stage" && !server.stageChannels) return;
        joinVoice({ visit: session.visit, accountId, address, channelId: next.id, channelName: next.name, communityName: server.name,
            memberId: server.memberId, canStream: !!next.canStream, ...next.type === "stage" && { stage: stageRights(next) } },
            next.canSpeak ? "publish" : "listen");
    }

    const draftKey = channel && channelDraftKey(channel);
    const owner = draftKey && view?.owners.get(draftKey);
    const draft = draftKey && view?.drafts.get(draftKey) || { text: "" };
    function updateDraft(change: DraftChange) {
        setView(current => {
            if (!current || !draftKey || current.owners.get(draftKey) !== owner) return current;
            const drafts = updateChannelDraft(current.drafts, draftKey, change);
            return drafts === current.drafts ? current : { ...current, drafts };
        });
    }
    // Losing one channel does not end a visit. If the session is over, this check
    // finds out.
    function closeChannel() {
        session?.check();
        setView(current => {
            if (!current || !channel || !draftKey || current.owners.get(draftKey) !== owner) return current;
            const channels = current.server.channels.filter(c => c.id !== channel.id);
            return {
                source: current.source, server: { ...current.server, channels },
                channel: current.channel?.id === channel.id ? inList(channels) : current.channel,
                ...syncChannelDrafts(channels, current)
            };
        });
    }
    function choose(next: Channel) {
        if (!channel || visible.current !== server) return;
        // As in Discord, the channel of an open thread leads back to its messages.
        if (next.id === channel.id) leaveThread.current();
        // As in Discord, a click joins. Inside the call it only opens the channel.
        if (!inChannel(accountId, address, next.id)) joinChannel(next);
        setView(current => current && current.server === server ? { ...current, channel: next } : current);
        lastChannel.current?.choose(next.id);
        chosen.current = next.id;
        picked.current = true;
        setBrowsing(false);
    }
    return <>
        {server && <PageTitle location={server.name} subsection={browsed ? browseTitle(onboarding) : channel && nameMark(channel.type) + channel.name} />}
        {ReactDOM.createPortal(<GuildSidebar guildId={ids.guild} name={server?.name ?? address} onMenu={onMenu} onKeyDown={navigateChannels}
            header={<ServerHeader guildId={ids.guild} name={server?.name ?? address} description={server?.branding?.description}
                onMenu={onMenu} onInvite={onInvite} banner={shownBanner && { src: shownBanner.src, scrolled: bannerMoves, broken: () => pictures?.broken({ banner: shownBanner.hash }) }} />}
            list={channel && server && settled && !asking && <GuildChannels ids={ids} address={address} onInvite={onInvite} read={read}
                channels={server.channels} categories={server.categories} selected={visibleChannel?.id ?? ""} listed={inSidebar} newThreads={new Set(threadNews.values())}
                banner={shownBanner && moveBanner}
                accountId={accountId} members={server.members}
                browse={offersBrowse ? { label: browseTitle(onboarding), selected: browsed, waiting: waits, open() {
                    chosen.current = channel.id;
                    setBrowsing(true);
                } } : undefined}
                manage={session && server.can?.manageChannels
                    ? target => settings.current && openSettings(settings.current, "channels", target) : undefined}
                select={choose} />} />, sidebar)}
        <div className="ic-community" ref={page} onClickCapture={used} onBeforeInputCapture={used} onInputCapture={used} onDropCapture={used} onKeyDownCapture={event => {
        used();
        scrollPage(event);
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
            {asking && server && onboarding?.onboarding ? <ErrorBoundary noop onError={() => leaveQuestions(true)}><JoiningQuestions name={server.name} setup={onboarding.onboarding} channels={server.channels} emoji={emoji}
                start={startedAnswers({ accountId, address })} keep={(chosen, step) => keepStarted({ accountId, address }, { chosen, step })} leave={() => leaveQuestions(true)}
                finish={async answers => {
                    const result = await onboardingState.current?.answer((setup, own) => withAnswers(setup.questions, wishesNow(own), answers));
                    return result && result.state !== "answered" ? answerText(result) : undefined;
                }} /></ErrorBoundary>
                : browsed && server && onboarding?.onboarding && onboardingState.current
                ? <ChannelsAndRoles server={server} view={onboarding} state={onboardingState.current} emoji={emoji} open={choose} resume={() => leaveQuestions(false)} />
                : settled && view && server && channel && draftKey && owner ? channel.type === "forum"
                ? <ForumConversation key={draftKey} room={{ ids, server, address, channel, session, emoji, refreshDirectory,
                    forumRefresh,
                    beginDelete: read.beginDelete,
                    revoked() {
                        // The channel list says whether the forum is still there.
                        closeChannel();
                        refreshDirectory.current();
                    }
                }}
                    expanded={expanded} toggle={() => setExpanded(!expanded)}
                    restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                        accountId, address, visit: session.visit, origin: server.origin, id: server.id
                    }, channel, title))}
                    draft={draft} update={updateDraft} />
                : hasCalls(channel.type)
                ? <CallConversation key={draftKey} room={{ ids, server, address, channel, session, refreshDirectory,
                    beginDelete: read.beginDelete,
                    revoked: session?.disconnect ?? closeChannel
                }} accountId={accountId} join={() => joinChannel(channel)}
                    expanded={expanded} toggle={() => setExpanded(!expanded)}
                    restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                        accountId, address, visit: session.visit, origin: server.origin, id: server.id
                    }, channel, title))} />
                : <TextChannel markRead={read.markRead} key={draftKey} arrived={read.arrived} newAfter={read.newAfter} room={{ ids, server, address, channel, session, refreshDirectory,
                avatarReceipts, attachmentReceipts, emoji, stickers: server.memberMessageStickers && stickers, liveKey, messageRefresh, forumRefresh, covered, leaveThread, threadNews, readThreads: setThreadNews, alerts: server.memberMentionCounts && alerts,
                publicDirectory: publicHistory ? directoryTimer : undefined,
                beginDelete: read.beginDelete,
                revoked: session && !server.memberMessageActions ? session.disconnect : closeChannel
            }}
                expanded={expanded} toggle={() => setExpanded(!expanded)}
                restoreAdmissionFocus={session?.admissionFocus && (title => session.admissionFocus?.restore({
                    accountId, address, visit: session.visit, origin: server.origin, id: server.id
                }, channel, title))}
                draft={draft} update={updateDraft} />
                : <div className="ic-loading" role="status">
                    {failed ? <>
                        <span>Couldn’t open <bdi>{address}</bdi>.</span>
                        <Button onClick={() => retry(i => i + 1)}>Retry</Button>
                    </> : server && settled ? "No channels are available." : "Opening community…"}
                    {session && <Button variant="secondary" onClick={session.signOut}>Sign out</Button>}
                    {session && <Button variant="secondary" onClick={() => session.leave()}>{leaveServer()}</Button>}
                </div>}
        </div>
    </>;
}

export function Community(props: Props) {
    return <Session key={props.session?.visit ?? props.accountId + ":" + props.address} {...props} />;
}
