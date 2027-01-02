// What an entry of the audit log says, in Discord's own words where it has them.
// Every name and value comes from the host and is only ever text.
import { findExportedComponentLazy } from "@webpack";
import { i18n } from "@webpack/common";
import type { ComponentType, ReactNode } from "react";

import { TextIcon } from "./discordParts";
import { discordText } from "./discordText";
import { forumMemberName } from "./memberProfile";
import type { AuditChange, AuditEntry, AuditValue } from "./membershipAudit";
import { ReactionIcon } from "./Reactions";
import { channelPermissions } from "./roleCatalog";
import type { Directory } from "./room";
import { nameMark } from "./stageScreen";

type IconType = ComponentType<{ size?: string; color?: string; }>;
// Discord's message and the English text that stands in for it.
type Words = readonly [hash: string, english: string];
type Kind = "server" | "channel" | "member" | "role" | "invite" | "message" | "thread" | "automod" | "emoji" | "sticker" | "question" | "onboarding";
type Tone = "create" | "update" | "delete";
interface Action { label: Words; says: Words; kind: Kind; tone: Tone; icon: IconType; }

const icon = (name: string) => findExportedComponentLazy(name) as IconType;
const RoleIcon = icon("ShieldUserIcon"), LinkIcon = icon("LinkIcon"), ChatIcon = icon("ChatIcon"), ThreadIcon = icon("ThreadIcon");
const UserIcon = icon("UserIcon"), HammerIcon = icon("HammerIcon"), TimeoutIcon = icon("ClockWarningIcon"), ServerIcon = icon("SettingsIcon");
const StickerIcon = icon("StickerIcon"), OnboardingIcon = icon("SignPostIcon");
const ChannelIcon = TextIcon as IconType;
export const Chevron = icon("ChevronSmallRightIcon");

const channel = { kind: "channel", icon: ChannelIcon } as const, role = { kind: "role", icon: RoleIcon } as const;
const emoji = { kind: "emoji", icon: ReactionIcon as IconType } as const, sticker = { kind: "sticker", icon: StickerIcon } as const;
const question = { kind: "question", icon: OnboardingIcon } as const;
const rules: Words = ["uhtbNU", "{user} updated channel overrides for {target}"];
export const auditActions = new Map<number, Action>([
    [1, { kind: "server", icon: ServerIcon, tone: "update", label: ["5INZa3", "Update Server"], says: ["LjZO31", "{user} made changes to {target}"] }],
    [10, { ...channel, tone: "create", label: ["2uh4vJ", "Create Channel"], says: ["wrYNG2", "{user} created a text channel {target}"] }],
    [11, { ...channel, tone: "update", label: ["mGsBLV", "Update Channel"], says: ["nTYk6B", "{user} made changes to {target}"] }],
    [12, { ...channel, tone: "delete", label: ["hCHzAr", "Delete Channel"], says: ["ynfvkm", "{user} removed {target}"] }],
    [13, { ...channel, tone: "create", label: ["8TnAMP", "Create Channel Permissions"], says: ["l5Cu1a", "{user} created channel overrides for {target}"] }],
    [14, { ...channel, tone: "update", label: ["Jqx0Bi", "Update Channel Permissions"], says: rules }],
    [15, { ...channel, tone: "delete", label: ["gBXOr4", "Delete Channel Permissions"], says: ["HASt/3", "{user} removed channel overrides for {target}"] }],
    [16, { ...channel, tone: "update", label: ["hKfSwp", "Move Channel"], says: ["", "{user} moved {target}"] }],
    [20, { kind: "member", icon: UserIcon, tone: "delete", label: ["Q1/hN8", "Kick Member"], says: ["B5hDZX", "{user} kicked {target}"] }],
    [22, { kind: "member", icon: HammerIcon, tone: "delete", label: ["NfPn+e", "Ban Member"], says: ["XklUm/", "{user} banned {target}"] }],
    [23, { kind: "member", icon: HammerIcon, tone: "create", label: ["XCsGfI", "Unban Member"], says: ["o3Y6HD", "{user} removed the ban for {target}"] }],
    [24, { kind: "member", icon: TimeoutIcon, tone: "update", label: ["F/jmNJ", "Update Member"], says: ["pznhLN", "{user} updated {target}"] }],
    [25, { kind: "member", icon: UserIcon, tone: "update", label: ["zAveSI", "Update Member Roles"], says: ["Vngfia", "{user} updated roles for {target}"] }],
    [30, { ...role, tone: "create", label: ["AbxKtv", "Create Role"], says: ["UTLTx6", "{user} created the role {target}"] }],
    [31, { ...role, tone: "update", label: ["t3Z6sU", "Update Role"], says: ["NRbN18", "{user} updated the role {target}"] }],
    [32, { ...role, tone: "delete", label: ["YsFpa4", "Delete Role"], says: ["4s63tb", "{user} deleted the role {target}"] }],
    [33, { ...role, tone: "update", label: ["g+lLUV", "Move Role"], says: ["", "{user} changed the order of the roles"] }],
    [40, { kind: "invite", icon: LinkIcon, tone: "create", label: ["0BNJdX", "Create Invite"], says: ["", "{user} created an invite"] }],
    [42, { kind: "invite", icon: LinkIcon, tone: "delete", label: ["iP40Az", "Delete Invite"], says: ["", "{user} deleted an invite"] }],
    [60, { ...emoji, tone: "create", label: ["RuWm0V", "Create Emoji"], says: ["7vekRO", "{user} created the emoji {target}"] }],
    [61, { ...emoji, tone: "update", label: ["WzdUY7", "Update Emoji"], says: ["IsCKfh", "{user} updated the emoji {target}"] }],
    [62, { ...emoji, tone: "delete", label: ["c3dK2L", "Delete Emoji"], says: ["JnUaVG", "{user} deleted the emoji {target}"] }],
    [72, { kind: "message", icon: ChatIcon, tone: "delete", label: ["daTfXh", "Delete Messages"], says: ["HPkD+M", "{user} deleted a message by {target} in {channel}"] }],
    [74, { kind: "message", icon: ChatIcon, tone: "create", label: ["", "Pin Message"], says: ["", "{user} pinned a message by {target} in {channel}"] }],
    [75, { kind: "message", icon: ChatIcon, tone: "delete", label: ["", "Unpin Message"], says: ["", "{user} unpinned a message by {target} in {channel}"] }],
    [90, { ...sticker, tone: "create", label: ["3DzNjU", "Create Sticker"], says: ["DRZifq", "{user} created the sticker {target}"] }],
    [91, { ...sticker, tone: "update", label: ["tdhW5b", "Update Sticker"], says: ["bhujGc", "{user} updated the sticker {target}"] }],
    [92, { ...sticker, tone: "delete", label: ["+ZhGOk", "Delete Sticker"], says: ["rGEP9U", "{user} deleted the sticker {target}"] }],
    [111, { kind: "thread", icon: ThreadIcon, tone: "update", label: ["rbIry3", "Update Thread"], says: ["PSsy4t", "{user} made changes to the thread {target}"] }],
    [140, { kind: "automod", icon: HammerIcon, tone: "create", label: ["", "Create AutoMod Rule"], says: ["", "{user} created the AutoMod rule {target}"] }],
    [141, { kind: "automod", icon: HammerIcon, tone: "update", label: ["", "Update AutoMod Rule"], says: ["", "{user} updated the AutoMod rule {target}"] }],
    [142, { kind: "automod", icon: HammerIcon, tone: "delete", label: ["", "Delete AutoMod Rule"], says: ["", "{user} deleted the AutoMod rule {target}"] }],
    [143, { kind: "message", icon: HammerIcon, tone: "delete", label: ["", "AutoMod Blocked Message"], says: ["", "AutoMod blocked a message from {target} in {channel}"] }],
    [163, { ...question, tone: "create", label: ["ZV9tqc", "Create Customization Question"], says: ["/8A1g2", "{user} created a new customization question"] }],
    [164, { ...question, tone: "update", label: ["PcOdvX", "Update Customization Question"], says: ["ArIrWI", "{user} updated the customization question {target}"] }],
    [165, { ...question, tone: "delete", label: ["+r33Na", "Delete Customization Question"], says: ["IuBTao", "{user} deleted the customization question {target}"] }],
    [166, { kind: "onboarding", icon: OnboardingIcon, tone: "create", label: ["uDADde", "Create Onboarding"], says: ["wDaq3/", "{user} started onboarding for this server"] }],
    [167, { kind: "onboarding", icon: OnboardingIcon, tone: "update", label: ["J1H1wg", "Update Onboarding"], says: ["yONu/l", "{user} updated onboarding for this server"] }]
]);
export const UnknownIcon = ServerIcon;

const madeChannel: Record<string, Words> = {
    category: ["T3KIjz", "{user} created a category {target}"], forum: ["VvNgHX", "{user} created a forum channel {target}"],
    voice: ["NPOy4G", "{user} created a voice channel {target}"], stage: ["", "{user} created a stage channel {target}"], announcement: ["eYP6UV", "{user} created an announcement channel {target}"]
};

// The missing, new and changed value of a key. One text can serve several.
type Line = { set?: Words; changed?: Words; cleared?: Words; };
const moved: Line = { set: ["isS8te", "In position {newValue}"], changed: ["t5uBis", "Moved from {oldValue} to {newValue}"] };
const lines: Partial<Record<Kind, Record<string, Line>>> = {
    server: {
        name: { changed: ["CkDiNH", "Set the server name to {newValue}"] },
        description: {
            set: ["QAVj1Y", "Set the server description to {newValue}"], changed: ["QAVj1Y", "Set the server description to {newValue}"],
            cleared: ["RP3Ey3", "Cleared the server description"]
        },
        icon_hash: {
            set: ["", "Changed the server icon"], changed: ["", "Changed the server icon"], cleared: ["", "Removed the server icon"]
        },
        banner_hash: {
            set: ["H7eE/9", "Set the server banner"], changed: ["H7eE/9", "Set the server banner"], cleared: ["Cxq4zO", "Removed the server banner"]
        },
        owner_id: { changed: ["8ltsLT", "Passed ownership to {newValue}"] }
    },
    channel: {
        name: { set: ["f8Rh0U", "Set the name to {newValue}"], changed: ["ebD4Qp", "Changed the name from {oldValue} to {newValue}"] },
        type: { set: ["Vn5zn2", "Set the type to {newValue}"], changed: ["aq4uWI", "Changed the type from {oldValue} to {newValue}"] },
        parent_id: {
            set: ["XbS++5", "Added to category {newValue}"], changed: ["UzQe83", "Moved from category {oldValue} to {newValue}"],
            cleared: ["JmRY4R", "Removed from category {oldValue}"]
        },
        position: moved,
        topic: {
            set: ["m+veAn", "Set the topic to {newValue}"], changed: ["esQcxn", "Changed the topic to {newValue}"],
            cleared: ["ws/1FA", "Cleared the topic"]
        },
        rate_limit_per_user: {
            set: ["7lirhF", "Set slowmode to {newValue} seconds"], changed: ["j4CCJR", "Set slowmode to {newValue} seconds"]
        }
    },
    role: {
        name: { set: ["QBmlaD", "With the name {newValue}"], changed: ["Lfs4r+", "Changed the name from {oldValue} to {newValue}"] },
        color: {
            set: ["92xIQp", "Set the color to {newValue}"], changed: ["92xIQp", "Set the color to {newValue}"],
            cleared: ["TK6E1H", "With no color"]
        },
        icon_hash: { set: ["iEE79/", "Set the icon"], changed: ["iEE79/", "Set the icon"], cleared: ["", "Removed the icon"] },
        unicode_emoji: {
            set: ["KiLMM0", "Set the unicode emoji"], changed: ["KiLMM0", "Set the unicode emoji"], cleared: ["", "Removed the unicode emoji"]
        },
        position: moved
    },
    member: {
        communication_disabled_until: {
            set: ["LXTQr5", "Set timeout for user until {newValue}"], changed: ["LXTQr5", "Set timeout for user until {newValue}"],
            cleared: ["ULSdnE", "Removed timeout"]
        }
    },
    thread: {
        member: { set: ["", "Added {newValue}"], cleared: ["", "Removed {oldValue}"] }
    },
    emoji: {
        name: { set: ["ahU1o5", "With the name {newValue}"], changed: ["wxs+vZ", "Changed the name from {oldValue} to {newValue}"] }
    },
    sticker: {
        name: { set: ["cdl0Yo", "With the name {newValue}"], changed: ["o3W2ly", "Changed the name from {oldValue} to {newValue}"] },
        tags: { set: ["zwL+S2", "With the tags {newValue}"], changed: ["VYfKA+", "Changed the tags from {oldValue} to {newValue}"] },
        description: {
            set: ["XeYKWJ", "With the description {newValue}"], changed: ["PSfeIj", "Changed the description from {oldValue} to {newValue}"],
            cleared: ["", "Cleared the description"]
        }
    },
    // Discord says "Set the title to empty" for a new title, which would be wrong here.
    question: {
        title: { set: ["", "With the title {newValue}"], changed: ["3Ukc/g", "Changed the title from {oldValue} to {newValue}"] },
        type: { set: ["", "Shown as {newValue}"], changed: ["", "Changed from {oldValue} to {newValue}"] },
        options: { changed: ["", "Changed the order of the answers from {oldValue} to {newValue}"] }
    },
    onboarding: {
        prompts: { changed: ["", "Changed the order of the questions from {oldValue} to {newValue}"] },
        default_channel_ids: { set: ["", "Added the default channel {newValue}"], cleared: ["", "Removed the default channel {oldValue}"] }
    },
    invite: {
        max_age: { set: ["Q+5kcO", "Which expires after {newValue}"] },
        max_uses: { set: ["3ygnwU", "Which expires after {newValue} uses"] }
    }
};
// An answer has an ID of its own, and its value is its title with its channels.
const answer: Line = {
    set: ["CZ1tyo", "Created answer {title}"], changed: ["", "Changed answer {oldValue} to {title}"], cleared: ["m3dt+K", "Deleted answer {title}"]
};
// What Discord says about a value that is on or off.
type Flags = Record<string, { on: Words; off: Words; }>;
const flags: Flags = {
    hoist: { on: ["gWfe24", "Hoisted"], off: ["+tb8kN", "Not hoisted"] },
    archived: { on: ["jDi9FK", "Closed the thread"], off: ["F6dvbT", "Reopened the thread"] },
    locked: {
        on: ["JSy1QW", "Locked the thread, restricting it to only be opened by moderators"],
        off: ["C7Jgo8", "Unlocked the thread, allowing it to be opened by non-moderators"]
    },
    invitable: { on: ["", "Let everyone in the thread add others"], off: ["", "Let only moderators and the author add others"] },
    pinned: { on: ["", "Pinned the thread"], off: ["", "Unpinned the thread"] },
    synced: { on: ["", "Uses the permissions of its category"], off: ["", "Has its own permissions"] },
    direct: { on: ["", "Anyone can join without an invite"], off: ["", "People need an invite to join"] }
};
// The same for keys that mean something else in other entries.
const ownFlags: Partial<Record<Kind, Flags>> = {
    question: {
        single_select: { on: ["v4WnR3", "Set the customization question to single select"], off: ["6Qg3uC", "Set the customization question to multi select"] },
        required: { on: ["0MPAM6", "Set the customization question to required"], off: ["pwsXir", "Set the customization question to optional"] },
        in_onboarding: { on: ["", "Asked when someone joins"], off: ["", "Not asked when someone joins"] }
    },
    onboarding: { enabled: { on: ["SODVIs", "Enabled Onboarding"], off: ["u8HY5U", "Disabled Onboarding"] } }
};
const names: Record<string, string> = {
    name: "Name", color: "Color", topic: "Topic", position: "Position", type: "Type", parent_id: "Category",
    hoist: "Shown separately", rate_limit_per_user: "Slowmode (seconds)", synced: "Synced permissions",
    guidelines: "Post guidelines", available_tags: "Tags", uses_left: "Uses left", inviter_id: "Inviter",
    description: "Description", tags: "Tags", title: "Title", single_select: "Single select", required: "Required",
    in_onboarding: "Asked when joining", max_age: "Invite age", max_uses: "Maximum uses", auto_archive_duration: "Auto-archive time (minutes)"
};

type Values = Record<string, string | number>;

function english(text: string, values: Values): ReactNode[] {
    return text.split(/\{(\w+)\}/).map((part, index) => index % 2 ? <strong key={index}><bdi>{values[part]}</bdi></strong> : part);
}

function say([hash, text]: Words, values: Values = {}): ReactNode {
    const plain = (children: ReactNode, key: string) => <bdi key={key}>{children}</bdi>;
    try {
        const message = hash && i18n.t[hash];
        const said = message && i18n.intl.format(message, { ...values, userHook: plain, targetHook: plain, channelHook: plain } as never);
        if (said && (!Array.isArray(said) || said.length)) return said as ReactNode;
    } catch { /* This Discord build has other words. */ }
    return english(text, values);
}

function channelName(server: Directory, id: string) {
    const channel = server.channels.find(channel => channel.id === id);
    return server.categories?.find(category => category.id === id)?.name ??
        (channel && nameMark(channel.type) + channel.name);
}
const nameChange = (entry: AuditEntry) => entry.changes.find(change => (change.key === "name" || change.key === "title") && !change.targetId);

// Something that is gone has the name that the entry still knows, or its ID.
function targetName(entry: AuditEntry, kind: Kind | undefined, server: Directory): string {
    const { targetId: id } = entry;
    if (id === null) return server.name;
    if (/^m_[A-Za-z0-9_-]{43}$/.test(id)) return forumMemberName(server.members, id);
    const known = kind === "channel" ? channelName(server, id) : kind === "role" ? server.roles?.find(role => role.id === id)?.name : undefined;
    const change = nameChange(entry);
    return known ?? String(change?.new ?? change?.old ?? id);
}

export function auditHeadline(entry: AuditEntry, server: Directory): ReactNode {
    const user = entry.userId === null ? "The server" : forumMemberName(server.members, entry.userId);
    const action = auditActions.get(entry.action);
    if (!action) return english(entry.targetId === null ? "{user}: action {action}" : "{user}: action {action} on {target}",
        { user, action: entry.action, target: targetName(entry, undefined, server) });
    if (entry.targetId === null && action.kind === "role" && entry.action !== 33) return english("{user} changed roles", { user });
    if (entry.targetId === null && action.kind === "channel") return english("{user} changed channels", { user });
    const type = entry.action === 10 && entry.changes.find(change => change.key === "type")?.new;
    return say(typeof type === "string" && Object.hasOwn(madeChannel, type) ? madeChannel[type] : action.says, {
        user, target: targetName(entry, action.kind, server), count: entry.count ?? 1,
        channel: entry.channelId === undefined ? "" : channelName(server, entry.channelId) ?? entry.channelId
    });
}

export const auditLabel = (action: number) => {
    const label = auditActions.get(action)?.label;
    return label ? discordText(...label) : "Action " + action;
};

const more: [bigint, string][] = [
    [0n, "Create Invite"], [1n, "Kick Members"], [2n, "Ban Members"], [3n, "Administrator"], [4n, "Manage Channels"], [5n, "Manage Server"],
    [7n, "View Audit Log"], [28n, "Manage Roles"], [30n, "Manage Expressions"], [43n, "Create Expressions"], [40n, "Time out members"]
];
const permissions = new Map<bigint, string>([...more, ...channelPermissions.map(({ bit, name }): [bigint, string] => [bit, name])]);

const bitsOf = (value?: AuditValue) => typeof value === "string" && /^[0-9]{1,20}$/.test(value) && BigInt(value) < 1n << 64n ? BigInt(value) : undefined;
function listBits(bits: bigint) {
    const found: string[] = [];
    for (let bit = 0n; bit < 64n; bit++) if (bits >> bit & 1n) found.push(permissions.get(bit) ?? "Permission " + bit);
    return found.join(", ");
}

// Which permissions were given, taken or left to the roles above.
function bitLines(title: string, given: bigint, taken: bigint, reset = 0n) {
    return ([["Granted", given], ["Denied", taken], ["Reset", reset]] as const).filter(([, bits]) => bits)
        .map(([word, bits]) => english(`${word}${title ? " for {title}" : ""}: {list}`, { title, list: listBits(bits) }));
}

function duration(seconds: number) {
    const [size, unit] = ([[86_400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]] as const).find(([size]) => seconds % size === 0)!;
    return new Intl.NumberFormat(undefined, { style: "unit", unit, unitDisplay: "long" }).format(seconds / size);
}

function valueText(key: string, value: AuditValue, server: Directory, kind?: Kind): string | number {
    if (typeof value === "string") {
        if (key === "owner_id" || key === "inviter_id" || key === "member") return forumMemberName(server.members, value);
        if (key === "parent_id") return channelName(server, value) ?? value;
        if (key === "communication_disabled_until" && !Number.isNaN(Date.parse(value))) {
            return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(Date.parse(value));
        }
    }
    if (key === "type" && kind === "question") return value === 1 ? "a dropdown" : "multiple choice";
    if (key === "max_age" && typeof value === "number" && value > 0) return duration(value);
    return typeof value === "boolean" ? value ? "Yes" : "No" : value;
}

const memberId = (id: string) => /^m_[A-Za-z0-9_-]{43}$/.test(id);
const recordedName = (id: string, all: AuditChange[]) => {
    const change = all.find(change => change.targetId === id && change.key === "name");
    const name = change?.new ?? change?.old;
    return typeof name === "string" ? name : undefined;
};
const subject = (id: string, server: Directory, all: AuditChange[]) => memberId(id) ? forumMemberName(server.members, id) :
    server.roles?.find(role => role.id === id)?.name ?? recordedName(id, all) ?? id;

function changeLines(change: AuditChange, all: AuditChange[], kind: Kind | undefined, server: Directory, removed: boolean): ReactNode[] {
    const { key, aboutId, old, new: now } = change;
    const beforeBits = bitsOf(old), afterBits = bitsOf(now);
    const isBits = (part: AuditChange) => [part.old, part.new].every(value => value === undefined || bitsOf(value) !== undefined);
    if ((kind === "channel" || aboutId !== undefined) && (key === "allow" || key === "deny") && isBits(change)) {
        // The two halves of one rule are told together, at the first of them.
        const halves = all.filter(other => (other.key === "allow" || other.key === "deny") && other.aboutId === aboutId && other.targetId === change.targetId && isBits(other));
        if (halves[0] !== change) return [];
        const [allow, deny] = ["allow", "deny"].map(name => halves.find(half => half.key === name));
        const [given, taken] = [allow, deny].map(half => (bitsOf(half?.new) ?? 0n) & ~(bitsOf(half?.old) ?? 0n));
        const lost = [allow, deny].reduce((bits, half) => bits | (bitsOf(half?.old) ?? 0n) & ~(bitsOf(half?.new) ?? 0n), 0n);
        return bitLines(aboutId ? subject(aboutId, server, all) : "", given, taken, lost & ~given & ~taken);
    }
    if (kind === "role" && key === "permissions" && isBits(change)) {
        const before = beforeBits ?? 0n, after = afterBits ?? 0n;
        if (removed && now === undefined) return [english("Permissions were {list}", { list: listBits(before) || "None" })];
        return bitLines("", after & ~before, before & ~after);
    }
    if (kind === "member" && (key === "$add" || key === "$remove")) return [english(key === "$add" ? "Added the role {role}" : "Removed the role {role}", { role: String(now ?? old) })];
    const own = kind && ownFlags[kind], flag = own && Object.hasOwn(own, key) ? own[key] : Object.hasOwn(flags, key) ? flags[key] : undefined;
    if (typeof now === "boolean" && flag) return [say(now ? flag.on : flag.off)];
    if (kind === "question" && key === "options" && aboutId !== undefined) {
        const words = old === undefined ? answer.set! : now === undefined ? answer.cleared! : answer.changed!;
        return [say(words, { title: String(now ?? old), oldValue: String(old) })];
    }
    const known = kind && lines[kind];
    const line = known && Object.hasOwn(known, key) ? known[key] : undefined;
    const words = now === undefined ? removed ? undefined : line?.cleared : old === undefined ? line?.set : line?.changed;
    const [before, after] = [old, now].map(value => value === undefined ? "" : valueText(key, value, server, kind));
    if (words) return [say(words, { oldValue: before, newValue: after, count: typeof after === "number" ? after : 1 })];
    const name = Object.hasOwn(names, key) ? names[key] : key;
    if (kind === "invite" && key === "inviter_id") return [english("Created by {user}", { user: now === undefined ? before : after })];
    if (old === undefined) return [english("{name}: {after}", { name, after })];
    return [english(now === undefined ? "{name} was {before}" : "Changed {name} from {before} to {after}", { name, before, after })];
}

// What is gone has lost no single value, so its lines say what it had.
const deletions = new Set([12, 32, 62, 92, 165]);

export function auditDetails(entry: AuditEntry, server: Directory): ReactNode[] {
    const kind = auditActions.get(entry.action)?.kind;
    const details = entry.changes.flatMap(change => {
        const { targetId } = change;
        // An entry about several things says for each line which one it is.
        const what = targetId && (channelName(server, targetId) ?? subject(targetId, server, entry.changes));
        const of = targetId === undefined ? kind : memberId(targetId) ? "member" : channelName(server, targetId) ? "channel" :
            server.roles?.some(role => role.id === targetId) ? "role" : kind;
        const removed = deletions.has(entry.action) || targetId !== undefined &&
            entry.changes.some(item => item.targetId === targetId && item.key === "name" && item.new === undefined);
        return changeLines(change, entry.changes, of, server, removed).map(line => what ? [<strong key="of"><bdi>{what}</bdi></strong>, ": ", line] : line);
    });
    if (entry.reason !== undefined) details.unshift(say(["2IW3C5", "With reason {newValue}"], { newValue: entry.reason }));
    if (entry.cut) details.push("More changed than fits here.");
    return details;
}
