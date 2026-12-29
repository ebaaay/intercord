import type { ViewIds } from "./viewIds";
import type { useReadState } from "./readState";
import type { api as Native, OwnershipState } from "./api";
import type { MemberVisit } from "./Membership";
import type { Channel } from "./chat";
import type { DraftAttachment } from "./draft";

export type Directory = Awaited<ReturnType<typeof Native.community>>;
export type OwnershipSummary = Pick<OwnershipState, "owner" | "revision">;
export type OwnershipView = OwnershipSummary & { targets?: OwnershipState["targets"]; };
export type Room = {
    ids: ViewIds; address: string; server: Directory; channel: Channel; session?: MemberVisit;
    revoked: () => void; refreshDirectory: React.MutableRefObject<() => void>;
    forumRefresh?: React.MutableRefObject<(idle?: boolean) => void>;
    attachmentReceipts?: WeakMap<DraftAttachment, string>;
    liveKey?: string;
    messageRefresh?: React.MutableRefObject<() => void>;
    pacePublicDirectory?: (healthy: boolean, history?: () => void) => void;
    beginDelete: ReturnType<typeof useReadState>["beginDelete"];
};
