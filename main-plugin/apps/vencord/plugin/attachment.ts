import { identifier, label, record } from "./validation";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENTS = 4;
const MAX_ENCODED = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3);
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export const ATTACHMENT_RESPONSE_LIMIT = 12 * 1024 * 1024;

export const DEFAULT_ATTACHMENT_LIMITS = {
    maxFileBytes: MAX_ATTACHMENT_BYTES,
    maxFilesPerMessage: MAX_MESSAGE_ATTACHMENTS
};

export function parseAttachmentLimits(value: unknown) {
    if (!record(value) || Object.keys(value).length !== 3 || value.version !== 1) {
        throw new Error("Unsupported attachment limits");
    }
    const { maxFileBytes, maxFilesPerMessage } = value;
    if (typeof maxFileBytes !== "number" || !Number.isSafeInteger(maxFileBytes) ||
        maxFileBytes < 1 || maxFileBytes > MAX_ATTACHMENT_BYTES ||
        typeof maxFilesPerMessage !== "number" || !Number.isSafeInteger(maxFilesPerMessage) ||
        maxFilesPerMessage < 1 || maxFilesPerMessage > MAX_MESSAGE_ATTACHMENTS) {
        throw new Error("Unsupported attachment limits");
    }
    return { maxFileBytes, maxFilesPerMessage };
}

export function validAttachmentId(value: unknown): value is string {
    return typeof value === "string" && value.length === 68 && /^att-[0-9a-f]{64}$/.test(value);
}

export function parseAttachmentIds(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || value.length > MAX_MESSAGE_ATTACHMENTS ||
        !Array.from(value).every(validAttachmentId) || new Set(value).size !== value.length) {
        throw new Error("Invalid message attachments");
    }
    return Array.from(value);
}

export function parseAttachmentReference(value: unknown) {
    if (!record(value) || Object.keys(value).length !== 5 || !validAttachmentId(value.id) || !validAttachmentDigest(value.sha256) ||
        typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > MAX_ATTACHMENT_BYTES) {
        throw new Error("Invalid message attachment");
    }
    return {
        id: value.id, filename: label(value.filename, 255), contentType: label(value.contentType, 128),
        size: value.size, sha256: value.sha256
    };
}

export function validAttachmentDigest(value: unknown): value is string {
    return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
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
        (padding === 1 && last % 4 !== 0) || size > MAX_ATTACHMENT_BYTES) throw new Error("Invalid attachment data");
    return size;
}

// A retry reuses its nonce, so the same file must always produce the same name.
export function uploadName(name: string) {
    const clean = name.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "").trim();
    return Array.from(clean).slice(0, 255).join("").trim() || "attachment";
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
    if (!record(body) || !Object.hasOwn(body, "channel")) return false;
    const { channel, scoped, ...input } = body;
    if ("scoped" in body && scoped !== true) return false;
    try {
        identifier(channel);
        parseAttachmentUpload(input);
        return true;
    } catch {
        return false;
    }
}

export async function readAttachmentFile(file: File) {
    if (file.size < 1 || file.size > MAX_ATTACHMENT_BYTES) throw new Error("Attachments must be 1 byte to 8 MiB");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
    }
    return btoa(chunks.join(""));
}

export function decodeAttachment(data: string) {
    const decoded = atob(data);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
    return bytes;
}

export async function verifyAttachmentDigest(data: string, expected: string) {
    const bytes = decodeAttachment(data);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") !== expected) {
        throw new Error("Invalid attachment digest");
    }
}
