import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { closeModal, Modal, openModal, useCallback, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { ReactNode } from "react";

import {
    membership, type MembershipObservation, type MembershipStatus, type OwnershipConsent, type OwnershipState, type OwnershipTransfer,
    type TimeoutState
} from "./api";
import { CommunityIcon, forgetIcon, rememberIcon } from "./CommunityIcon";
import { captureAdmissionFocus, type AdmissionFocus } from "./admissionFocus";
import { cancel, discordText, leaveServer } from "./discordText";
import { dropDrafts } from "./draftStore";
import type { ReadLifetime, ReadsHost } from "./hostReads";
import { setUnreadBadge } from "./unreadBadge";
import { dropAlerts } from "./mentionNotice";
import { type InviteActions, inviteActions } from "./inviteActions";
import { activePinSelector } from "./messageKeys";
import { pressGuard } from "./pressGuard";
import { forgetInvite, waitingInvite } from "./inviteCodes";
import { pastedInvite } from "./inviteTarget";
import { joinDisclosure, memberLabels } from "./memberProfile";
import { failureText } from "./signInFailure";
import { unlessLimited } from "./rateLimit";
import { record } from "./validation";
import type { Removal } from "./chat";
import { voice } from "./voice";
import type { EditableChannel, OwnerChannelSnapshot } from "./channelCatalog";
import type { ChannelPermissions } from "./channelRules";
import type { ChannelAction, ChannelResult, StoredChannel } from "./membershipChannelEditor";
import type { AutoModSave } from "./membershipAutoMod";
import type { AuditPage, AuditQuery } from "./membershipAudit";
import type { BanPage, ModerationAction, ModerationResult } from "./membershipModeration";
import type { ExpressionAction, ExpressionResult, PictureAnswer, PictureName } from "./expressions";
import { dropStarted } from "./onboardingState";
import type { OnboardingAction, OnboardingResult } from "./onboarding";
import type { IconResult } from "./membershipIcon";
import type { CommunitySettings, SettingsResult, SettingsValues } from "./membershipSettings";
import type { RoleAction, RoleResult } from "./membershipRoles";

type Destination = Omit<Extract<MembershipObservation, { state: "ready"; }>, "state">;
type CommunityLocation = Pick<Destination, "name" | "domain" | "origin" | "id"> & { issuer?: string; };
type Bridge = NonNullable<typeof membership>;

function consentResponse(doc: unknown, memberId: string): OwnershipConsent {
    if (!record(doc) || Object.keys(doc).length !== 3 || doc.memberId !== memberId ||
        typeof doc.targetGeneration !== "number" || !Number.isSafeInteger(doc.targetGeneration) ||
        doc.targetGeneration < 1 || doc.targetGeneration > 9_007_199_254_740_991 ||
        typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) || doc.revision < 0 ||
        doc.revision > 9_007_199_254_740_991) {
        throw new Error("Invalid ownership consent response");
    }
    return { memberId, targetGeneration: doc.targetGeneration, revision: doc.revision };
}

function transferResponse(doc: unknown, target: string): OwnershipTransfer {
    if (!record(doc) || Object.keys(doc).length !== 3 || doc.member !== target ||
        typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) ||
        doc.revision < 1 || doc.revision > 9_007_199_254_740_991 || typeof doc.retry !== "boolean") {
        throw new Error("Invalid ownership transfer response");
    }
    return { member: target, revision: doc.revision, retry: doc.retry };
}

function timeoutMember(value: unknown): value is string {
    return typeof value === "string" && /^m_[A-Za-z0-9_-]{43}$/.test(value);
}

function timeoutInteger(value: unknown, minimum: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= 9_007_199_254_740_991;
}

function timeoutStateResponse(doc: unknown): TimeoutState {
    if (!record(doc) || Object.keys(doc).length !== 2 || !Array.isArray(doc.members) || !Array.isArray(doc.timeouts) ||
        doc.members.length > 256 || doc.timeouts.length > 256) throw new Error("Invalid member timeout state");
    const active = new Map<string, number>();
    const members = doc.members.map(item => {
        if (!record(item) || Object.keys(item).length !== 2) throw new Error("Invalid member timeout state");
        const member = item.member, generation = item.generation;
        if (!timeoutMember(member) || !timeoutInteger(generation, 1) || active.has(member)) {
            throw new Error("Invalid member timeout state");
        }
        active.set(member, generation);
        return { member, generation };
    });
    const seen = new Set<string>();
    const timeouts = doc.timeouts.map(item => {
        if (!record(item) || Object.keys(item).length !== 4) throw new Error("Invalid member timeout state");
        const member = item.member, generation = item.generation, until = item.until, revision = item.revision;
        if (!timeoutMember(member) || !timeoutInteger(generation, 1) || !timeoutInteger(until, 1) ||
            !timeoutInteger(revision, 0) || active.get(member) !== generation || seen.has(member)) {
            throw new Error("Invalid member timeout state");
        }
        seen.add(member);
        return { member, generation, until, revision };
    });
    return { members, timeouts };
}

export interface MemberVisit {
    reads: ReadsHost;
    onEnding: (lifetime: ReadLifetime) => void;
    visit: string;
    domain: string;
    origin: string;
    id: string;
    memberId: string;
    admissionFocus?: AdmissionFocus;
    // Settles once a session that is over shows so.
    check: () => void | Promise<void>;
    disconnect: () => void;
    signOut: () => Promise<void>;
    // Runs after the question has closed without leaving.
    leave: (restoreFocus?: () => void) => void;
    ownership: (background?: boolean) => Promise<OwnershipState | undefined>;
    consentOwnership: () => Promise<OwnershipConsent>;
    transfer: (target: string) => Promise<OwnershipTransfer>;
    timeouts: () => Promise<TimeoutState | undefined>;
    moderate: (action: ModerationAction, requestId: string) => Promise<ModerationResult>;
    bans: (after?: string) => Promise<BanPage | undefined>;
    autoMod: (change?: AutoModSave) => ReturnType<NonNullable<typeof membership>["autoMod"]>;
    auditLog: (query: AuditQuery) => Promise<AuditPage | undefined>;
    // The community's name changed while this visit is open.
    renamed: (name: string) => void;
    readChannel: (id: string) => Promise<StoredChannel | undefined>;
    readChannelPermissions: (id: string) => Promise<ChannelPermissions | undefined>;
    changeChannel: (action: ChannelAction, requestId: string) => Promise<ChannelResult>;
    readSettings: () => Promise<CommunitySettings | undefined>;
    roleSettings: (action?: RoleAction, requestId?: string) => Promise<RoleResult>;
    saveSettings: (before: CommunitySettings, values: SettingsValues, requestId: string) => Promise<SettingsResult>;
    changeIcon: (from: string | null, data: string | null, requestId: string) => Promise<IconResult>;
    expressions: (action: ExpressionAction) => Promise<ExpressionResult>;
    expressionPicture: (name: PictureName) => Promise<PictureAnswer>;
    onboarding: (action: OnboardingAction) => Promise<OnboardingResult>;
    // Unset if the host has no invites that members can manage.
    invites?: InviteActions;
    ownerChannels: () => Promise<OwnerChannelSnapshot | undefined>;
    replaceChannels: (revision: number, edits: EditableChannel[]) => Promise<{ state: "saved" | "conflict" | "denied" | "invalid" | "unauthorized" | "unavailable" | "indeterminate"; revision?: number; }>;
}

interface Prompt {
    state: "prompt";
    destination?: CommunityLocation;
    title: string;
    detail: string;
    action?: { label: string; invite?: boolean; code?: string; run: (invite?: string) => void; };
    // Why the last try sent nothing. The prompt stays open.
    problem?: string;
    dismiss: () => void;
    cancel: boolean;
}

interface LeaveQuestion { name: string; direct: boolean; run: () => void; dismiss: () => void; }

type View = Prompt | { state: "public"; } | { state: "active"; session: MemberVisit; confirmation?: LeaveQuestion; };

interface Props {
    accountId: string;
    address: string;
    onClose: () => void;
    onJoined?: (host: Destination) => void;
    onLeft?: (host: Destination) => void;
    children: (session?: MemberVisit) => ReactNode;
}

// Marks of closed views that are still on their way to their host.
const closingReads = new Map<string, Promise<void>>();
const readKey = (accountId: string, origin: string, id: string) => JSON.stringify([accountId, origin, id]);

// The native bridge owns verification, proof, admission and host credentials.
// Each prompt, click and asynchronous result also belongs to one visible visit.
function openVisit(bridge: Bridge, { accountId, address, onClose, onJoined, onLeft }: Omit<Props, "children">,
    display: (view: View) => void, retry: () => void, required: { current: boolean; },
    beginFocus?: (owner: Parameters<typeof captureAdmissionFocus>[1]) => ReturnType<typeof captureAdmissionFocus>) {
    const visit = crypto.randomUUID();
    let retired = false;
    let destination: CommunityLocation | undefined;
    let current: View | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let admissionFocus: ReturnType<typeof captureAdmissionFocus>;
    let readLifetime: ReadLifetime | undefined;
    let flushing: { screen: View; hidden: Promise<void>; } | undefined;

    function stopReads() {
        flushing = undefined;
        readLifetime?.stop();
        readLifetime = undefined;
    }

    // For a sign-in that is over. Another view alone ends no call. The main process
    // ends it too, but only after the microphone here has closed.
    const endCall = (why?: Removal) => voice?.signedOut(call => call.accountId === accountId && call.address === address, why);

    function show(next: View) {
        if (current?.state === "active" && next.state !== "active") endCall();
        clearTimeout(timer);
        current = next;
        display(next);
    }

    // Leaving the view keeps a working session for the next visit. Anything
    // else ends it.
    function close(leaving = false) {
        const screen = current;
        const keep = leaving && screen?.state === "active";
        const flush = keep ? readLifetime : undefined;
        admissionFocus?.cancel();
        current = undefined;
        clearTimeout(timer);
        if (retired) return;
        retired = true;
        if (screen?.state === "active" && !leaving) endCall();
        if (flush && screen?.state === "active") {
            const hidden = bridge.hide(visit, true);
            flushing = { screen, hidden };
            void hidden.catch(() => {});
            const key = readKey(accountId, screen.session.origin, screen.session.id);
            const done = flush.finish().finally(stopReads).catch(() => {});
            const queued = Promise.all([closingReads.get(key), done]).then(() => {
                if (closingReads.get(key) === queued) closingReads.delete(key);
            });
            closingReads.set(key, queued);
        } else {
            stopReads();
            (keep ? bridge.hide(visit) : bridge.close(visit)).catch(() => {});
        }
    }

    function prompt(title: string, detail: string, action?: Prompt["action"], cancel: boolean | "restart" = false, bare = false): View {
        const screen: Prompt = {
            state: "prompt", destination: bare ? undefined : destination, title, detail, cancel: !!cancel,
            action: action && {
                ...action,
                run: invite => { if (current === screen) action.run(invite); }
            },
            dismiss() {
                if (current !== screen) return;
                if (cancel) bridge.cancel(visit).catch(() => {});
                close();
                // Stopping a sign-in leads back to the sign-in screen, on a new visit.
                if (cancel === "restart") retry();
                else onClose();
            }
        };
        show(screen);
        return screen;
    }

    function clearMarks() {
        setUnreadBadge(accountId, address, false);
        dropAlerts(accountId, address);
    }

    // `bare` leaves out the addresses. They help with a fault, and this is none.
    function ended([title, detail]: readonly [title: string, detail: string], bare = false) {
        clearMarks();
        close();
        prompt(title, detail, { label: "Check again", run() {
            close();
            retry();
        } }, false, bare);
    }

    // The host ended the membership, so the picture goes as it does after leaving.
    function removed(text: readonly [title: string, detail: string]) {
        void forgetIcon(address, accountId);
        ended(text, true);
    }

    function disconnected(status?: MembershipStatus) {
        const reason = status?.state === "disconnected" ? status.reason : undefined;
        if (reason) endCall(reason);
        if (reason === "banned") return removed(failureText.banned);
        if (reason === "kicked") return removed(["You were kicked from this server", "You can join again. If it asks for an invite, you need a new one."]);
        ended(["Disconnected on this device", "Sign in again to check your membership."]);
    }

    // Poll only local status. An uncertain response must never replay an exchange
    // or submit another join. Switching screens also invalidates any pending poll.
    function watch(screen: View, delay: number, accept: (status: MembershipStatus) => void) {
        let running: Promise<void> | undefined, again = false;
        async function read() {
            clearTimeout(timer);
            do {
                again = false;
                const status = await bridge.status(visit).catch(() => undefined);
                if (current !== screen) return;
                if (!status) return disconnected();
                accept(status);
            } while (again && current === screen);
            if (current === screen) timer = setTimeout(check, delay);
        }
        // Whoever asks during a check gets a later answer, because the one on its way
        // may not know yet that the sign-in has ended, nor why.
        function check() {
            if (current !== screen) return Promise.resolve();
            if (running) again = true;
            return running ??= read().finally(() => { running = undefined; });
        }
        timer = setTimeout(check, delay);
        return check;
    }

    function expired() {
        ended(["Session expired", "Sign in again to check your membership."]);
    }

    function ready(host: Destination, status: Extract<MembershipStatus, { memberId: string; }>) {
        const { memberId } = status;
        function verify(next: MembershipStatus) {
            if (next.state === "expired") return expired();
            if (next.state !== status.state || !("memberId" in next) || next.memberId !== memberId) disconnected(next);
        }
        if (status.state === "inactive") {
            admissionFocus?.cancel();
            const code = waitingInvite(address);
            // What others will call this person, and what the community keeps.
            const poster = memberLabels([{ id: memberId, profile: status.shares }], []).get(memberId)!;
            const kept = joinDisclosure(status.shares ?? {});
            const screen = prompt("You're not a member yet",
                (host.direct
                    ? "Join to appear in the member list and read and post messages as " + poster + "."
                    : (code ? "The invite you pasted is filled in. Join" : "Enter an invite code to join") + " and post as " + poster + ".") +
                    (kept && " " + kept),
                host.direct ? { label: "Join community", run: () => exchange(host, memberId) }
                    : { label: "Join with invite", invite: true, code, run: input => {
                        const pasted = pastedInvite(input ?? "", address, host.aliases);
                        if ("refused" in pasted) return display({ ...screen as Prompt, problem: pasted.refused });
                        // It works once at most, whatever the answer is.
                        forgetInvite(address);
                        void exchange(host, memberId, pasted.code, pasted.alias);
                    } }, true);
            watch(screen, 5000, verify);
            return;
        }
        // A member needs no invite.
        forgetInvite(address);

        const dropHere = () => {
            dropDrafts(place => place.accountId === accountId && place.origin === host.origin && place.id === host.id);
            forgetInvite(address);
        };
        admissionFocus?.approve();
        try { onJoined?.(host); } catch { /* Bookmark persistence must not block the host session. */ }
        let confirmation: LeaveQuestion | undefined;
        let ownershipRequest: Promise<OwnershipState | undefined> | undefined;
        async function readOwnership() {
            const state = await bridge.ownership(visit);
            if (current !== screen) throw new Error("No member session");
            return state;
        }
        function refreshOwnership() {
            if (!ownershipRequest) {
                ownershipRequest = readOwnership().finally(() => {
                    ownershipRequest = undefined;
                });
            }
            return ownershipRequest;
        }
        async function reconcileSession(error: unknown): Promise<never> {
            if (current !== screen) throw error;
            const next = await bridge.status(visit).catch(() => undefined);
            if (current !== screen) throw error;
            if (!next || next.state === "disconnected") {
                disconnected(next);
                throw error;
            }
            if (next.state === "expired") {
                expired();
                throw error;
            }
            if (next.state !== "active" || next.memberId !== memberId) {
                disconnected();
                throw error;
            }
            throw error;
        }
        async function readTimeouts(): Promise<TimeoutState | undefined> {
            if (current !== screen) throw new Error("No member session");
            try {
                const result = await bridge.timeouts(visit);
                if (current !== screen) throw new Error("No member session");
                return result === undefined ? undefined : timeoutStateResponse(result);
            } catch (error) {
                return reconcileSession(error);
            }
        }
        const screen: Extract<View, { state: "active"; }> = { state: "active", session: {
            reads: {
                async load(mentions) {
                    // A returning visit starts with the previous visit's final position.
                    const earlier = closingReads.get(readKey(accountId, host.origin, host.id));
                    if (earlier) await earlier;
                    if (current !== screen) throw new Error("No member session");
                    return (mentions ? bridge.readState(visit, true) : bridge.readState(visit)).catch(reconcileSession);
                },
                async save(revision, marks, mentions) {
                    if (flushing?.screen === screen) await flushing.hidden;
                    if (current !== screen && flushing?.screen !== screen) throw new Error("No member session");
                    return (mentions ? bridge.markRead(visit, revision, marks, true) : bridge.markRead(visit, revision, marks)).catch(reconcileSession);
                }
            },
            onEnding(lifetime) { if (current === screen) readLifetime = lifetime; },
            visit, memberId, domain: host.domain, origin: host.origin, id: host.id, admissionFocus,
            check: () => check(),
            disconnect: () => { if (current === screen) disconnected(); },
            async signOut() {
                if (current !== screen) return;
                stopReads();
                clearMarks();
                const waiting = prompt("Signing out", "Disconnecting this device.");
                const confirmed = await bridge.signOut(visit).catch(() => false);
                dropHere();
                if (current !== waiting) return;
                if (confirmed) ended(["Signed out on this device", "Your membership and other devices are unchanged."]);
                else disconnected();
            },
            leave(restoreFocus) {
                if (current !== screen) return;
                if (confirmation) return;
                const dialog: LeaveQuestion = {
                    name: destination?.name ?? host.name, direct: host.direct,
                    dismiss() {
                        if (current !== screen || confirmation !== dialog) return;
                        confirmation = undefined;
                        display(screen);
                        restoreFocus?.();
                    },
                    async run() {
                        if (current !== screen || confirmation !== dialog) return;
                        stopReads();
                        clearMarks();
                        const waiting = prompt("Leaving community", "Closing now won't undo a completed departure.");
                        const left = await bridge.leave(visit).catch(() => false);
                        if (left === true) {
                            dropHere();
                            try { onLeft?.({ ...host, name: destination?.name ?? host.name }); } catch { /* Bookmark persistence must not block departure. */ }
                            if (current !== waiting) return;
                            ended(["Left community", "Your sidebar shortcut is still available."]);
                        }
                        else if (current === waiting) ended(["Couldn't confirm whether you left", "Sign in again to check your membership."]);
                    }
                };
                confirmation = dialog;
                display({ ...screen, confirmation });
            },
            ownership(background = false) {
                return refreshOwnership().catch(error => {
                    // The view already has a verified owner. A brief outage must
                    // not close the visit, only a session that really ended.
                    if (background) return reconcileSession(error);
                    if (current === screen) ended(["Couldn't check ownership", "Owner-only controls are unavailable until this session is verified again."]);
                    throw error;
                });
            },
            consentOwnership() {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.consentOwnership(visit, host.origin, host.id).then(result => {
                    if (current !== screen) throw new Error("No member session");
                    return consentResponse(result, memberId);
                }, async error => {
                    // A rejected consent must not be replayed. Reconcile only the
                    // local session so a revoked credential retires this visit now.
                    if (current !== screen) throw error;
                    const next = await bridge.status(visit).catch(() => undefined);
                    if (current !== screen) throw error;
                    if (!next || next.state === "disconnected") {
                        disconnected(next);
                        throw error;
                    }
                    if (next.state === "expired") {
                        expired();
                        throw error;
                    }
                    if (next.state !== "active" || next.memberId !== memberId) {
                        disconnected();
                        throw error;
                    }
                    throw error;
                });
            },
            transfer(target: string) {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.transfer(visit, target).then(result => {
                    if (current !== screen) throw new Error("No member session");
                    return transferResponse(result, target);
                }, async error => {
                    // A failed transfer is terminal for this confirmation. Reconcile
                    // only local status so a revoked credential retires this visit.
                    if (current !== screen) throw error;
                    const next = await bridge.status(visit).catch(() => undefined);
                    if (current !== screen) throw error;
                    if (!next || next.state === "disconnected") {
                        disconnected(next);
                        throw error;
                    }
                    if (next.state === "expired") {
                        expired();
                        throw error;
                    }
                    if (next.state !== "active" || next.memberId !== memberId) {
                        disconnected();
                        throw error;
                    }
                    throw error;
                });
            },
            timeouts: readTimeouts,
            async moderate(action: ModerationAction, requestId: string) {
                if (current !== screen) return { state: "unauthorized" } as const;
                const result = await bridge.moderate(visit, action, requestId);
                // The host may have ended the session. Show that now.
                if (result.state === "unauthorized") check();
                return result;
            },
            bans(after?: string) {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.bans(visit, after).catch(reconcileSession);
            },
            autoMod(change) {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.autoMod(visit, change).catch(reconcileSession);
            },
            auditLog(query: AuditQuery) {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.auditLog(visit, query).then(result => unlessLimited(result)).catch(reconcileSession);
            },
            renamed(name: string) {
                if (current !== screen || !destination || destination.name === name) return;
                destination = { ...destination, name };
                try { onJoined?.({ ...host, name }); } catch { /* As above. */ }
            },
            readChannel(id: string) {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.readChannel(visit, id).catch(reconcileSession);
            },
            readChannelPermissions(id: string) {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.readChannelPermissions(visit, id).catch(reconcileSession);
            },
            async changeChannel(action: ChannelAction, requestId: string) {
                if (current !== screen) return { state: "unauthorized" } as const;
                const result = await bridge.changeChannel(visit, action, requestId);
                if (result.state === "unauthorized") check();
                return result;
            },
            readSettings() {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.readSettings(visit).catch(reconcileSession);
            },
            async roleSettings(action?: RoleAction, requestId?: string) {
                if (current !== screen) return { state: "unauthorized" };
                const result = await bridge.roleSettings(visit, action, requestId);
                if ("state" in result && result.state === "unauthorized") check();
                return result;
            },
            async saveSettings(before: CommunitySettings, values: SettingsValues, requestId: string) {
                if (current !== screen) return { state: "unauthorized" } as const;
                const result = await bridge.saveSettings(visit, before, values, requestId);
                // The host may have ended the session. Show that now.
                if (result.state === "unauthorized") check();
                return result;
            },
            async changeIcon(from: string | null, data: string | null, requestId: string) {
                if (current !== screen) return { state: "unauthorized" } as const;
                const result = await bridge.changeIcon(visit, from, data, requestId);
                if (result.state === "unauthorized") check();
                return result;
            },
            async expressions(action: ExpressionAction) {
                if (current !== screen) return { state: "unauthorized" } as const;
                const result = await bridge.expressions(visit, action);
                if (result.state === "unauthorized") check();
                return result;
            },
            expressionPicture: (name: PictureName) => current === screen ? bridge.expressionPicture(visit, name) : Promise.resolve(undefined),
            async onboarding(action: OnboardingAction) {
                if (current !== screen) return { state: "unauthorized" } as const;
                const result = await bridge.onboarding(visit, action);
                if (result.state === "unauthorized") check();
                return result;
            },
            ...host.invites && { invites: inviteActions(bridge, visit, memberId, () => current === screen) },
            ownerChannels() {
                if (current !== screen) return Promise.reject(new Error("No member session"));
                return bridge.ownerChannels(visit);
            },
            replaceChannels(revision: number, edits: EditableChannel[]) {
                if (current !== screen) return Promise.resolve({ state: "unauthorized" } as const);
                return bridge.replaceChannels(visit, revision, edits);
            },
        } };
        show(screen);
        const check = watch(screen, 5000, verify);
    }

    async function exchange(host: Destination, joining?: string, invite?: string, alias?: string) {
        // Whoever joins again is asked again.
        if (joining) dropStarted(place => place.accountId === accountId && place.address === address);
        admissionFocus?.cancel();
        admissionFocus = beginFocus?.({ accountId, address, visit, origin: host.origin, id: host.id });
        const screen = joining
            ? prompt("Joining community", "Closing now won't undo a completed join. Sign in again to check.")
            : prompt("Signing in", "Continue in your browser. The page asks for the code from the desktop prompt either before or after you sign in there. You have two minutes. " +
                "If no page opened, or it opened with the wrong Discord account, type " +
                (host.issuer ? host.issuer + "/pair" : "the address from the desktop prompt") +
                " into the browser where the right account is signed in, and paste the code there.", undefined, "restart");
        function result(status: MembershipStatus) {
            if (current !== screen || status.state === "pending") return;
            if (status.state === "expired") return expired();
            if (status.state === "disconnected") return disconnected(status);
            if ((status.state === "active" || status.state === "inactive") && /^m_[A-Za-z0-9_-]{43}$/.test(status.memberId) &&
                (!joining || status.state === "active" && status.memberId === joining)) {
                ready(host, status);
            } else if (joining && status.state === "failed" && status.reason === "invite") {
                ended(failureText.invite);
            } else if (status.state === "failed" && status.reason === "banned") {
                removed(failureText.banned);
            } else if (joining) {
                ended(["Couldn't confirm your join", "Sign in again to check whether you joined before trying again."]);
            } else if (status.state === "failed" && status.reason) {
                ended(failureText[status.reason]);
            } else {
                ended(["Couldn't sign in", "Something went wrong, and this client can't tell what. Choose Check again to start over."]);
            }
        }
        const inviteArgs: [code?: string, alias?: string] = alias === undefined ? [invite] : [invite, alias];
        const status = await (joining
            ? bridge.join(visit, host.origin, host.id, ...inviteArgs)
            : bridge.signIn(visit, host.origin, host.id)).catch(() => ({ state: "failed" as const }));
        if (current !== screen) return;
        if (status.state === "pending") watch(screen, 750, result);
        else result(status);
    }

    const loading = prompt("Checking community", address, undefined, true);
    bridge.observe(visit, accountId, address).catch(() => undefined).then(host => {
        if (current !== loading) return;
        // A call that still runs needs the kept sign-in. A host that did not answer says nothing about it.
        if (host && host.state !== "active" && host.state !== "failed") endCall();
        // After consent is offered, a retry must never silently downgrade this
        // selection to anonymous access or the guest composer.
        if (host?.state === "unsupported" && !required.current) return show({ state: "public" });
        if (host?.state === "unavailable") {
            required.current = true;
            destination = host;
            return ended(["Membership required", "This build of Intercord has no sign-in service, so you can't sign in to this community."]);
        }
        if (host?.state === "untrusted") {
            required.current = true;
            destination = host;
            return ended(["Can't sign in here", "This community doesn't name the sign-in service that this version of Intercord uses. Update Intercord, or ask the community's operator. Nothing was sent to a sign-in service."]);
        }
        if (host?.state === "active") {
            required.current = true;
            destination = host;
            return ready(host, { state: "active", memberId: host.memberId });
        }
        if (host?.state !== "ready") {
            return ended(["Couldn't verify this community", "Check the address or try again."]);
        }
        required.current = true;
        destination = host;
        void rememberIcon(accountId, address, host);
        const joining = host.direct ? "If you're new, you'll confirm before joining." : "If you're new, you'll need an invite code to join.";
        prompt(host.issuer ? "Sign in with Discord" : "Intercord ID test sign-in", host.issuer
            ? "You sign in with Discord in your browser and enter your password at Discord only. The sign-in service, run by the Intercord " +
                "project, sees your Discord sign-in and basic profile. The " +
                "community's operator receives your Discord user ID and a member ID for this community, never a Discord password or " +
                "token, and can read ordinary messages" + (host.voice ? " and hear voice calls" : "") + (host.pictures ? " and see what you share in them" : "") + ". The community also receives your Discord display name, user name " +
                "and picture, and shows them to its members. " + joining
            : "This test uses simulated identities, not your Discord account. The operator gets a community-specific " +
                "member ID and can read ordinary messages. " + joining,
            { label: host.direct ? "Sign in to join" : "Sign in", run: () => exchange(host) }, true);
    });
    return () => close(true);
}

function MembershipPrompt({ screen, address, accountId, bindRegion }: { screen: Prompt; address: string; accountId: string; bindRegion?: (node: HTMLElement | null) => void; }) {
    const code = useRef<HTMLInputElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    useLayoutEffect(() => {
        const focus = document.activeElement;
        // The initial check may give way to the community without a sign-in prompt.
        // Keep the pin focused until there is an action to take.
        if (focus === document.body || focus?.matches('[data-ic-slot="page"]') ||
            (screen.action && focus?.matches(activePinSelector))) heading.current?.focus();
    }, [screen]);
    const { destination } = screen;
    return <main className="ic-membership" ref={bindRegion}>
        <section>
            <h2 ref={heading} tabIndex={-1}><bdi>{screen.title}</bdi></h2>
            {destination && <dl>
                <dt>Community</dt><dd><CommunityIcon account={accountId} address={address} name={destination.name} host={destination} /> <bdi>{destination.name}</bdi></dd>
                <dt>Domain</dt><dd><bdi>{destination.domain}</bdi></dd>
                <dt>Operator</dt><dd><bdi>{destination.origin}</bdi></dd>
                <dt>Community ID</dt><dd><bdi>{destination.id}</bdi></dd>
                {destination.issuer && <><dt>Sign-in service</dt><dd><bdi>{destination.issuer}</bdi></dd></>}
            </dl>}
            <div role="status"><Paragraph>{screen.detail}</Paragraph></div>
            {screen.action?.invite && <label>Invite code
                <input ref={code} type="password" autoComplete="off" required defaultValue={screen.action.code}
                    pattern="(?:.*#)?[A-Za-z0-9_\-]{42}[AEIMQUYcgkosw048]\s*"
                    title="Paste the invite, or its 43-character code." />
            </label>}
            <div role="alert">{screen.problem && <Paragraph>{screen.problem}</Paragraph>}</div>
            <div className="ic-membership-buttons">
                {screen.action && <Button onClick={() => {
                    if (screen.action?.invite && !code.current?.reportValidity()) return;
                    screen.action?.run(code.current?.value);
                }}>{screen.action.label}</Button>}
                <Button variant="secondary" onClick={screen.dismiss}>{screen.cancel ? "Cancel" : "Close"}</Button>
            </div>
        </section>
    </main>;
}

// Discord's own question, in the app's language.
function LeaveDialog({ question }: { question: LeaveQuestion; }) {
    useLayoutEffect(() => {
        const { name, direct, run, dismiss } = question;
        const guard = pressGuard();
        const key = openModal(modal => <Modal {...modal} role="alertdialog" title={discordText("1GX6P/", `Leave '${name}'`, { name })}
            subtitle={direct ? discordText("ZHTXVD", `Are you sure you want to leave ${name}?`, { name })
                : discordText("ZEXC0r", `Are you sure you want to leave ${name}? You won’t be able to re-join this server unless you are re-invited.`, { name })}
            actions={[
                { text: cancel(), variant: "secondary", onClick: modal.onClose },
                { text: leaveServer(), variant: "critical-primary", onClick: () => { if (guard.ready()) run(); } }
            ]} />, { onCloseCallback: dismiss });
        return () => {
            guard.stop();
            closeModal(key);
        };
    }, [question]);
    return null;
}

export function Membership({ address, accountId, onClose, onJoined, onLeft, children }: Props) {
    const required = useRef(false);
    const region = useRef<HTMLElement | null>(null);
    const focus = useRef<ReturnType<typeof captureAdmissionFocus>>(undefined);
    const bindRegion = useCallback((node: HTMLElement | null) => {
        if (!node && region.current) focus.current?.depart();
        region.current = node;
    }, []);
    const [attempt, retry] = useState(0);
    const [view, display] = useState<View>();
    const joinedRef = useRef(onJoined);
    const leftRef = useRef(onLeft);
    joinedRef.current = onJoined;
    leftRef.current = onLeft;
    const reportJoined = useCallback((host: Destination) => joinedRef.current?.(host), []);
    const reportLeft = useCallback((host: Destination) => leftRef.current?.(host), []);
    useLayoutEffect(() => {
        if (!membership) return;
        function dismiss() {
            const pin = document.querySelector<HTMLElement>(activePinSelector);
            onClose();
            pin?.focus();
        }
        return openVisit(membership, { accountId, address, onClose: dismiss, onJoined: reportJoined, onLeft: reportLeft }, display, () => retry(i => i + 1), required, owner =>
            focus.current = region.current ? captureAdmissionFocus(region.current, owner) : undefined);
    }, [address, accountId, onClose, reportJoined, reportLeft, attempt]);
    if (!membership || view?.state === "public") return children();
    if (view?.state === "active") return <>
        {children(view.session)}
        {view.confirmation && <LeaveDialog question={view.confirmation} />}
    </>;
    return view ? <MembershipPrompt screen={view} address={address} accountId={accountId} bindRegion={bindRegion} /> : null;
}
