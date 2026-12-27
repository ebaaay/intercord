import type { DraftAttachment } from "./draft";

// Photos carry the place where they were taken, and everyone who can read the channel can
// download the original. Take that out on the sender's side, before the upload. The picture
// itself is copied byte for byte. Only the orientation stays, because the photo needs it.
//
// Each format has a list of the parts to keep, so an unknown part is dropped. If a file is
// not built as expected, nothing is guessed: `undefined` means that it stays as it is.

type Bytes = Uint8Array<ArrayBuffer>;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const EXIF = [0x45, 0x78, 0x69, 0x66, 0, 0];
const ascii = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0));
const startsWith = (bytes: Uint8Array, start: ArrayLike<number>, at = 0) =>
    bytes.length >= at + start.length && Array.from(start).every((byte, index) => bytes[at + index] === byte);
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function join(parts: Uint8Array[]): Bytes {
    const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let at = 0;
    for (const part of parts) {
        bytes.set(part, at);
        at += part.length;
    }
    return bytes;
}

// Upright if the data is damaged, as in the thumbnail service.
export function exifOrientation(exif: Uint8Array | undefined) {
    if (!exif) return 1;
    const tiff = startsWith(exif, EXIF) ? exif.subarray(EXIF.length) : exif;
    const little = startsWith(tiff, [0x49, 0x49, 0x2a, 0]);
    if (!little && !startsWith(tiff, [0x4d, 0x4d, 0, 0x2a])) return 1;
    const data = view(tiff);
    try {
        const start = data.getUint32(4, little);
        const count = data.getUint16(start, little);
        for (let at = start + 2; at < start + 2 + count * 12; at += 12) {
            if (data.getUint16(at, little) !== 0x0112) continue;
            const type = data.getUint16(at + 2, little);
            if (data.getUint32(at + 4, little) !== 1 || (type !== 3 && type !== 4)) return 1;
            const value = type === 3 ? data.getUint16(at + 8, little) : data.getUint32(at + 8, little);
            return value >= 1 && value <= 8 ? value : 1;
        }
    } catch (error) {
        if (!(error instanceof RangeError)) throw error;
    }
    return 1;
}

// The smallest EXIF data that says how to turn the photo, and nothing else.
function orientationOnly(orientation: number) {
    return new Uint8Array([
        0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1,
        0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0,
        0, 0, 0, 0
    ]);
}

function cleanJpeg(bytes: Bytes): Bytes | undefined {
    const data = view(bytes);
    const parts: Uint8Array[] = [];
    let exif: Uint8Array | undefined;
    let at = 2;
    while (at + 1 < bytes.length) {
        if (bytes[at] !== 0xff) return;
        const marker = bytes[at + 1];
        // Any number of 0xff may stand before a marker.
        if (marker === 0xff) {
            at++;
            continue;
        }
        if (marker === 0xd9) {
            // Phones put more pictures behind this one, each with its own metadata.
            const orientation = exifOrientation(exif);
            const turned = orientation === 1 ? [] : [join([
                new Uint8Array([0xff, 0xe1, 0, 34]), new Uint8Array(EXIF), orientationOnly(orientation)
            ])];
            return join([bytes.subarray(0, 2), ...turned, ...parts, bytes.subarray(at, at + 2)]);
        }
        if (at + 4 > bytes.length) return;
        const end = at + 2 + data.getUint16(at + 2);
        if (end < at + 4 || end > bytes.length) return;
        const content = bytes.subarray(at + 4, end);
        if (marker === 0xe0) {
            // The header may hold a small copy of the picture, from before it was edited.
            if (startsWith(content, ascii("JFIF\0")) && content.length >= 14) {
                parts.push(new Uint8Array([0xff, 0xe0, 0, 16]), content.subarray(0, 12), new Uint8Array(2));
            }
        } else if (marker === 0xe1) {
            // The first one counts, as in Pillow and in the thumbnail service.
            if (startsWith(content, EXIF)) exif ??= content;
        } else if ((marker === 0xe2 && startsWith(content, ascii("ICC_PROFILE\0"))) ||
            (marker === 0xee && startsWith(content, ascii("Adobe"))) || (marker >= 0xc0 && marker <= 0xcf) ||
            (marker >= 0xda && marker <= 0xdf)) {
            parts.push(bytes.subarray(at, end));
        } else if (marker !== 0xfe && (marker < 0xe2 || marker > 0xef)) {
            return;
        }
        at = end;
        if (marker !== 0xda) continue;
        // The pixels. Inside them, 0xff is followed by 0 or a restart marker.
        while (at + 1 < bytes.length && (bytes[at] !== 0xff || bytes[at + 1] === 0 ||
            (bytes[at + 1] >= 0xd0 && bytes[at + 1] <= 0xd7))) at++;
        parts.push(bytes.subarray(end, at));
    }
    return undefined;
}

const pngKept = new Set("IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP cICP mDCV cLLI sBIT bKGD hIST sPLT pHYs acTL fcTL fdAT"
    .split(" "));

function crc32(bytes: Uint8Array) {
    let crc = -1;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return ~crc >>> 0;
}

function pngChunk(name: string, content: Uint8Array) {
    const chunk = join([new Uint8Array(4), ascii(name), content, new Uint8Array(4)]);
    view(chunk).setUint32(0, content.length);
    view(chunk).setUint32(chunk.length - 4, crc32(chunk.subarray(4, -4)));
    return chunk;
}

function cleanPng(bytes: Bytes): Bytes | undefined {
    const data = view(bytes);
    const parts: Uint8Array[] = [];
    let exif: Uint8Array | undefined;
    for (let at = PNG.length; at + 12 <= bytes.length;) {
        const end = at + 12 + data.getUint32(at);
        if (end > bytes.length) return;
        const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
        if (!/^[A-Za-z]{4}$/.test(name) || (name === "IHDR") !== (at === PNG.length)) return;
        if (pngKept.has(name)) parts.push(bytes.subarray(at, end));
        // A decoder must not ignore an unknown chunk with a capital letter.
        else if (/^[A-Z]/.test(name)) return;
        else if (name === "eXIf") exif ??= bytes.subarray(at + 8, end - 4);
        if (name === "IEND") {
            const orientation = exifOrientation(exif);
            // Right behind the header, where every reader looks.
            if (orientation !== 1) parts.splice(1, 0, pngChunk("eXIf", orientationOnly(orientation)));
            return join([bytes.subarray(0, PNG.length), ...parts]);
        }
        at = end;
    }
    return undefined;
}

function riffChunk(name: string, content: Uint8Array) {
    const chunk = join([ascii(name), new Uint8Array(4), content, new Uint8Array(content.length % 2)]);
    view(chunk).setUint32(4, content.length, true);
    return chunk;
}

function riffChunks(bytes: Uint8Array) {
    const data = view(bytes);
    const chunks: { name: string; content: Uint8Array; }[] = [];
    for (let at = 0; at < bytes.length;) {
        if (at + 8 > bytes.length) return;
        const end = at + 8 + data.getUint32(at + 4, true);
        if (end > bytes.length) return;
        chunks.push({ name: String.fromCharCode(...bytes.subarray(at, at + 4)), content: bytes.subarray(at + 8, end) });
        at = end + (end - at) % 2;
    }
    return chunks;
}

const webpPicture = ["ALPH", "VP8 ", "VP8L"];
const webpKept = [...webpPicture, "ICCP", "ANIM"];

function cleanWebp(bytes: Bytes): Bytes | undefined {
    const end = view(bytes).getUint32(4, true) + 8;
    const chunks = end <= bytes.length ? riffChunks(bytes.subarray(12, end)) : undefined;
    if (!chunks?.length) return;
    // A file without the extended header has room for the picture only.
    const extended = chunks[0].name === "VP8X" ? chunks[0].content : undefined;
    if (!extended) return webpPicture.includes(chunks[0].name) ? wrap([riffChunk(chunks[0].name, chunks[0].content)]) : undefined;
    if (extended.length < 10) return;
    const parts: Uint8Array[] = [];
    for (const { name, content } of chunks.slice(1)) {
        if (webpKept.includes(name)) parts.push(riffChunk(name, content));
        else if (name === "VP8X") return;
        else if (name === "ANMF") {
            const frame = content.length >= 16 ? riffChunks(content.subarray(16)) : undefined;
            if (!frame) return;
            parts.push(riffChunk(name, join([content.subarray(0, 16),
                ...frame.filter(part => webpPicture.includes(part.name)).map(part => riffChunk(part.name, part.content))])));
        }
    }
    const orientation = exifOrientation(chunks.find(chunk => chunk.name === "EXIF")?.content);
    const header = Uint8Array.from(extended.subarray(0, 10));
    // Says whether EXIF and XMP follow.
    header[0] &= ~0x0c;
    if (orientation !== 1) {
        header[0] |= 0x08;
        parts.push(riffChunk("EXIF", orientationOnly(orientation)));
    }
    return wrap([riffChunk("VP8X", header), ...parts]);

    function wrap(content: Uint8Array[]) {
        return riffChunk("RIFF", join([ascii("WEBP"), ...content]));
    }
}

const isJpeg = (bytes: Uint8Array) => startsWith(bytes, [0xff, 0xd8, 0xff]);
const isPng = (bytes: Uint8Array) => startsWith(bytes, PNG);
const isWebp = (bytes: Uint8Array) => startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8);
const isCleanable = (bytes: Uint8Array) => isJpeg(bytes) || isPng(bytes) || isWebp(bytes);

// The same file without its metadata, or undefined if that cannot be done safely.
export function withoutMetadata(bytes: Bytes): Bytes | undefined {
    return isJpeg(bytes) ? cleanJpeg(bytes) : isPng(bytes) ? cleanPng(bytes) : isWebp(bytes) ? cleanWebp(bytes) : undefined;
}

// Formats without a place for a location need no warning.
const harmless = /^image\/(gif|bmp|x-icon|vnd\.microsoft\.icon)$/;

export interface CleanedFile {
    file: File;
    // The sender should know that a location may still be in there.
    mayHoldLocation: boolean;
}

// The upload, its size and its digest are those of the result. An attempt that is repeated
// must send the same bytes, so do this once, when the file enters the draft.
export async function cleanFile(file: File): Promise<CleanedFile> {
    const type = file.type.toLowerCase();
    const mayHoldLocation = /^(image|video)\//.test(type) && !harmless.test(type);
    let content: Bytes | undefined;
    try {
        // By content, because a name or a type can be wrong.
        const start = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        if (isCleanable(start)) content = new Uint8Array(await file.arrayBuffer());
    } catch {
        // The upload reads the file again, fails too, and says so.
    }
    if (!content) return { file, mayHoldLocation };
    const bytes = withoutMetadata(content);
    if (!bytes) return { file, mayHoldLocation: true };
    const { name, lastModified } = file;
    return { file: new File([bytes], name, { type: file.type, lastModified }), mayHoldLocation: false };
}

// The only way for a file into a draft, however the user chose it.
export async function draftAttachment(file: File): Promise<DraftAttachment> {
    return { ...await cleanFile(file), nonce: crypto.randomUUID() };
}
