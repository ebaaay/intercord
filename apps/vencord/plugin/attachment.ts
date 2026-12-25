import { identifier, label, record } from "./validation";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENCODED = 4 * Math.ceil(MAX_BYTES / 3);
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export const ATTACHMENT_RESPONSE_LIMIT = 12 * 1024 * 1024;

export function validAttachmentId(value: unknown): value is string {
    return typeof value === "string" && value.length === 68 && /^att-[0-9a-f]{64}$/.test(value);
}

export function attachmentSize(data: unknown) {
    if (typeof data !== "string" || data.length < 4 || data.length > MAX_ENCODED || data.length % 4 !== 0) {
        throw new Error("Invalid attachment data");
    }
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const payload = data.slice(0, data.length - padding);
    const last = alphabet.indexOf(payload[payload.length - 1]);
    const size = data.length / 4 * 3 - padding;
    if (/[^A-Za-z0-9+/]/.test(payload) || (padding === 2 && last % 16 !== 0) ||
        (padding === 1 && last % 4 !== 0) || size > MAX_BYTES) throw new Error("Invalid attachment data");
    return size;
}

export function parseAttachmentUpload(input: unknown) {
    if (!record(input) || Object.keys(input).length !== 4 || typeof input.data !== "string") {
        throw new Error("Invalid attachment upload");
    }
    const { data } = input;
    attachmentSize(data);
    return {
        nonce: identifier(input.nonce), filename: label(input.filename, 255),
        contentType: label(input.contentType, 128), data
    };
}

export function allowedAttachmentUpload(body: unknown) {
    if (!record(body) || Object.keys(body).length !== 5 || !Object.hasOwn(body, "channel")) return false;
    const { channel, ...input } = body;
    try {
        identifier(channel);
        parseAttachmentUpload(input);
        return true;
    } catch {
        return false;
    }
}

export async function verifyAttachmentDigest(data: string, expected: string) {
    const decoded = atob(data);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") !== expected) {
        throw new Error("Invalid attachment digest");
    }
}
