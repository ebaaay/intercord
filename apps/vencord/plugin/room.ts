import type { NewThreads } from "./threadNews";
import type { ViewIds } from "./viewIds";
import type { useReadState } from "./readState";
import type { api as Native, OwnershipState } from "./api";
import type { MemberVisit } from "./Membership";
import type { Channel } from "./chat";
import type { createMentionAlerts } from "./mentionAlert";
import type { EmojiView, StickerView } from "./emojiList";
import type { Names } from "./mentions";
import type { DraftAttachment } from "./draft";
import type { createDirectoryTimer } from "./directoryTimer";

export type Directory = Awaited<ReturnType<typeof Native.community>>;
export type OwnershipSummary = Pick<OwnershipState, "owner" | "revision">;
export type OwnershipView = OwnershipSummary & { targets?: OwnershipState["targets"]; };
export type Room = {
    ids: ViewIds; address: string; server: Directory; channel: Channel; session?: MemberVisit;
    revoked: () => void; refreshDirectory: React.MutableRefObject<() => void>;
    forumRefresh?: React.MutableRefObject<(idle?: boolean) => void>;
    // Whether a thread covers the channel, so that nobody sees what arrives in it.
    covered?: React.MutableRefObject<boolean>;
    // Goes back to the channel from its open thread, whose unsent text stays.
    leaveThread?: React.MutableRefObject<() => void>;
    // Private threads with something new, in every channel.
    threadNews?: NewThreads;
    readThreads?: (change: (news: NewThreads) => NewThreads) => void;
    // Whom a mention can name. Only for hosts with mentions.
    names?: Names;
    emoji?: EmojiView;
    // Only for hosts with stickers in messages.
    stickers?: StickerView;
    alerts?: Pick<ReturnType<typeof createMentionAlerts>, "page">;
    avatarReceipts?: Set<string>;
    attachmentReceipts?: WeakMap<DraftAttachment, string>;
    liveKey?: string;
    messageRefresh?: React.MutableRefObject<() => void>;
    publicDirectory?: Pick<ReturnType<typeof createDirectoryTimer>, "pace" | "notice">;
    beginDelete: ReturnType<typeof useReadState>["beginDelete"];
};
