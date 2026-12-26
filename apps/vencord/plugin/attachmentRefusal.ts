import { record } from "./validation";

// "files" means that the host no longer has a file that the message names.
export type StorageReason = "member_storage" | "community_storage";
export type AttachmentReason = StorageReason | "files";

export interface AttachmentRefusal {
    attachmentRefused: AttachmentReason;
}

export class AttachmentRefusedResponse extends Error {
    attachmentRefused: AttachmentReason;
    constructor(reason: AttachmentReason) {
        super("Attachment refused");
        this.attachmentRefused = reason;
    }
}

// The body is exact. A proxy in front of the host can also answer 413, and that
// says nothing about the space that is left.
export function parseStorageFull(doc: unknown): StorageReason | undefined {
    return record(doc) && Object.keys(doc).length === 2 && typeof doc.error === "string" &&
        (doc.reason === "member_storage" || doc.reason === "community_storage") ? doc.reason : undefined;
}

// Electron keeps only the text of an error, so a refusal crosses as a value.
export async function reportRefusal<T>(request: Promise<T>): Promise<T | AttachmentRefusal> {
    try {
        return await request;
    } catch (error) {
        if (!(error instanceof AttachmentRefusedResponse)) throw error;
        return { attachmentRefused: error.attachmentRefused };
    }
}

export function unlessRefused<T>(result: T | AttachmentRefusal): T {
    if (typeof result === "object" && result !== null && "attachmentRefused" in result) {
        throw new AttachmentRefusedResponse(result.attachmentRefused);
    }
    return result as T;
}

export function noSpaceText(reason: StorageReason | undefined) {
    if (reason === "member_storage") return "You have no space left for files in this community.";
    if (reason === "community_storage") return "This community has no space left for files.";
}
