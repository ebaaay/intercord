import type { DraftAttachment } from "./draft";

// Photos carry the place where they were taken, and everyone who can read the channel can
// download the original. Take that out on the sender's side, before the upload. The picture
// itself is copied byte for byte. Only the orientation stays, because the photo needs it.
//
// Each format has a list of the parts to keep, so an unknown part is dropped. If a file is
// not built as expected, nothing is guessed: `undefined` means that it stays as it is.

type Bytes = Uint8Array<ArrayBuffer>;

const ascii = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0));
// Made once. A crafted file can have a million parts to compare.
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const [EXIF, JFIF, ICC, ADOBE, RIFF, WEBP] = ["Exif\0\0", "JFIF\0", "ICC_PROFILE\0", "Adobe", "RIFF", "WEBP"].map(ascii);

function startsWith(bytes: Uint8Array, start: ArrayLike<number>, at = 0) {
    if (bytes.length < at + start.length) return false;
    for (let index = 0; index < start.length; index++) if (bytes[at + index] !== start[index]) return false;
    return true;
}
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

// Collects what stays. Neighbours become one range, because a crafted file can have a million parts.
function collector(bytes: Bytes) {
    const parts: Uint8Array[] = [];
    let from = 0, to = 0;
    function flush() {
        if (to > from) parts.push(bytes.subarray(from, to));
        from = to = 0;
    }
    return {
        keep(start: number, end: number) {
            if (start !== to || to === from) {
                flush();
                from = start;
            }
            to = end;
        },
        add(...made: Uint8Array[]) {
            flush();
            parts.push(...made);
        },
        done() {
            flush();
            return join(parts);
        }
    };
}

function cleanJpeg(bytes: Bytes): Bytes | undefined {
    const data = view(bytes);
    const kept = collector(bytes);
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
            kept.keep(at, at + 2);
            const orientation = exifOrientation(exif);
            const turned = orientation === 1 ? [] : [new Uint8Array([0xff, 0xe1, 0, 34]), EXIF, orientationOnly(orientation)];
            return join([bytes.subarray(0, 2), ...turned, kept.done()]);
        }
        if (at + 4 > bytes.length) return;
        const start = at + 4, end = at + 2 + data.getUint16(at + 2);
        if (end < start || end > bytes.length) return;
        if (marker === 0xe0) {
            // The header may hold a small copy of the picture, from before it was edited.
            if (end - start >= 14 && startsWith(bytes, JFIF, start)) {
                kept.add(new Uint8Array([0xff, 0xe0, 0, 16]), bytes.subarray(start, start + 12), new Uint8Array(2));
            }
        } else if (marker === 0xe1) {
            // The first one counts, as in Pillow and in the thumbnail service.
            if (!exif && end - start >= EXIF.length && startsWith(bytes, EXIF, start)) exif = bytes.subarray(start, end);
        } else if ((marker === 0xe2 && startsWith(bytes, ICC, start)) || (marker === 0xee && startsWith(bytes, ADOBE, start)) ||
            (marker >= 0xc0 && marker <= 0xcf) || (marker >= 0xda && marker <= 0xdf)) {
            kept.keep(at, end);
        } else if (marker !== 0xfe && (marker < 0xe2 || marker > 0xef)) {
            return;
        }
        at = end;
        if (marker !== 0xda) continue;
        // The pixels. Inside them, 0xff is followed by 0 or a restart marker.
        while (at + 1 < bytes.length && (bytes[at] !== 0xff || bytes[at + 1] === 0 ||
            (bytes[at + 1] >= 0xd0 && bytes[at + 1] <= 0xd7))) at++;
        kept.keep(end, at);
    }
    return undefined;
}

// Four letters as they are read at once.
const tag = (name: string) => view(ascii(name)).getUint32(0);
const [IHDR, IEND, PNG_EXIF] = ["IHDR", "IEND", "eXIf"].map(tag);
const pngKept = new Set("IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP cICP mDCV cLLI sBIT bKGD hIST sPLT pHYs acTL fcTL fdAT"
    .split(" ").map(tag));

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
    const kept = collector(bytes);
    let exif: Uint8Array | undefined, header = 0;
    for (let at = PNG.length; at + 12 <= bytes.length;) {
        const end = at + 12 + data.getUint32(at);
        if (end > bytes.length) return;
        const name = data.getUint32(at + 4);
        if ((name === IHDR) !== (at === PNG.length)) return;
        if (name === IHDR) header = end;
        else if (pngKept.has(name)) kept.keep(at, end);
        else {
            // A decoder must not ignore an unknown chunk with a capital letter.
            for (let letter = at + 4; letter < at + 8; letter++) {
                const small = bytes[letter] >= 0x61 && bytes[letter] <= 0x7a;
                const large = bytes[letter] >= 0x41 && bytes[letter] <= 0x5a;
                if (!small && (!large || letter === at + 4)) return;
            }
            if (name === PNG_EXIF) exif ??= bytes.subarray(at + 8, end - 4);
        }
        if (name === IEND) {
            const orientation = exifOrientation(exif);
            // Right behind the header, where every reader looks.
            const turned = orientation === 1 ? [] : [pngChunk("eXIf", orientationOnly(orientation))];
            return join([bytes.subarray(0, header), ...turned, kept.done()]);
        }
        at = end;
    }
    return undefined;
}

const [VP8X, ANMF, WEBP_EXIF] = ["VP8X", "ANMF", "EXIF"].map(tag);
const webpPicture = new Set(["ALPH", "VP8 ", "VP8L"].map(tag));
const webpKept = new Set([...webpPicture, tag("ICCP"), tag("ANIM")]);

function riffChunk(name: string, content: Uint8Array) {
    const chunk = join([ascii(name), new Uint8Array(4), content, new Uint8Array(content.length % 2)]);
    view(chunk).setUint32(4, content.length, true);
    return chunk;
}

// Calls `visit` with the name of each chunk, its start, and the start and end of its content, until
// one says no. False if a chunk is cut off.
function readRiff(bytes: Bytes, from: number, to: number, visit: (name: number, at: number, start: number, end: number) => boolean) {
    const data = view(bytes);
    for (let at = from; at < to;) {
        const start = at + 8;
        if (start > to) return false;
        const end = start + data.getUint32(at + 4, true);
        if (end > to || !visit(data.getUint32(at), at, start, end)) return false;
        at = end + (end - start) % 2;
    }
    return true;
}

function cleanWebp(bytes: Bytes): Bytes | undefined {
    const end = view(bytes).getUint32(4, true) + 8;
    if (end > bytes.length || end < 20) return;
    const kept = collector(bytes);
    let exif: Uint8Array | undefined, header: Uint8Array | undefined, simple = false;
    // With the padding, which can be missing at the very end.
    function keep(at: number, start: number, stop: number) {
        const padded = stop + (stop - start) % 2;
        if (padded <= end) kept.keep(at, padded);
        else kept.add(bytes.subarray(at, stop), new Uint8Array(1));
    }
    const read = readRiff(bytes, 12, end, (name, at, start, stop) => {
        if (at === 12) {
            // A file without the extended header has room for the picture only.
            if (name !== VP8X) {
                simple = webpPicture.has(name);
                if (simple) keep(at, start, stop);
                return simple;
            }
            if (stop - start < 10) return false;
            header = bytes.slice(start, start + 10);
        } else if (simple) return true;
        else if (name === VP8X) return false;
        else if (webpKept.has(name)) keep(at, start, stop);
        else if (name === WEBP_EXIF) exif ??= bytes.subarray(start, stop);
        else if (name === ANMF) {
            if (stop - start < 16) return false;
            const frame = collector(bytes);
            let whole = true;
            frame.keep(start, start + 16);
            const valid = readRiff(bytes, start + 16, stop, (part, partAt, partStart, partStop) => {
                const padded = partStop + (partStop - partStart) % 2;
                if (!webpPicture.has(part)) whole = false;
                else if (padded <= stop) frame.keep(partAt, padded);
                else {
                    whole = false;
                    frame.add(bytes.subarray(partAt, partStop), new Uint8Array(1));
                }
                return true;
            });
            if (!valid) return false;
            if (whole) keep(at, start, stop);
            else kept.add(riffChunk("ANMF", frame.done()));
        }
        return true;
    });
    if (!read) return;
    const orientation = exifOrientation(exif);
    const parts: Uint8Array[] = [WEBP];
    if (header) {
        // Says whether EXIF and XMP follow.
        header[0] &= ~0x0c;
        if (orientation !== 1) header[0] |= 0x08;
        parts.push(riffChunk("VP8X", header));
    }
    parts.push(kept.done());
    if (header && orientation !== 1) parts.push(riffChunk("EXIF", orientationOnly(orientation)));
    return riffChunk("RIFF", join(parts));
}

const [GIF87, GIF89, LOOP, LOOP_OLD, GIF_ICC] = ["GIF87a", "GIF89a", "NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"].map(ascii);

function cleanGif(bytes: Bytes): Bytes | undefined {
    const kept = collector(bytes);
    const colors = (flags: number) => flags & 0x80 ? 3 << (flags & 7) + 1 : 0;
    // Behind the last of the blocks that start here, each with its length in front.
    function blocks(at: number) {
        while (at < bytes.length && bytes[at] !== 0) at += 1 + bytes[at];
        return at + 1;
    }
    if (bytes.length < 13) return;
    let at = 13 + colors(bytes[10]);
    kept.keep(0, at);
    while (at < bytes.length) {
        let end: number, stays = true;
        if (bytes[at] === 0x3b) {
            kept.keep(at, at + 1);
            return kept.done();
        } else if (bytes[at] === 0x2c) {
            if (at + 10 > bytes.length) return;
            end = blocks(at + 11 + colors(bytes[at + 9]));
        } else if (bytes[at] === 0x21) {
            const label = bytes[at + 1];
            end = blocks(at + 2);
            // Timing, text that belongs to the picture, how often it repeats, and colors.
            stays = label === 0xf9 || label === 0x01 || (label === 0xff && bytes[at + 2] === 11 &&
                [LOOP, LOOP_OLD, GIF_ICC].some(name => startsWith(bytes, name, at + 3)));
        } else return;
        if (end > bytes.length) return;
        if (stays) kept.keep(at, end);
        at = end;
    }
    return undefined;
}

const isJpeg = (bytes: Uint8Array) => startsWith(bytes, [0xff, 0xd8, 0xff]);
const isPng = (bytes: Uint8Array) => startsWith(bytes, PNG);
const isWebp = (bytes: Uint8Array) => startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8);
const isGif = (bytes: Uint8Array) => startsWith(bytes, GIF87) || startsWith(bytes, GIF89);
const isCleanable = (bytes: Uint8Array) => isJpeg(bytes) || isPng(bytes) || isWebp(bytes) || isGif(bytes);

// The same file without its metadata, or undefined if that cannot be done safely.
export function withoutMetadata(bytes: Bytes): Bytes | undefined {
    return isJpeg(bytes) ? cleanJpeg(bytes) : isPng(bytes) ? cleanPng(bytes) : isWebp(bytes) ? cleanWebp(bytes) :
        isGif(bytes) ? cleanGif(bytes) : undefined;
}

// Formats that can hold a location and are not cleaned here. Chrome knows no type for many of
// them, such as the HEIC photos of an iPhone, so their first bytes decide.
const uncleanable: [start: Uint8Array, at: number][] = [
    // HEIC, AVIF, MP4, QuickTime and the raw photos built like them.
    ...["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].map((name): [Uint8Array, number] => [ascii(name), 4]),
    // TIFF, and the raw photos built like it.
    ...["II*\0", "MM\0*", "II+\0", "MM\0+", "IIRO", "IIRS", "MMOR", "IIU\0", "FUJIFILM"].map((name): [Uint8Array, number] => [ascii(name), 0]),
    // JPEG XL, JPEG 2000, Matroska with WebM, and Photoshop.
    [Uint8Array.of(0xff, 0x0a), 0], [ascii("JXL "), 4], [ascii("jP  "), 4], [Uint8Array.of(0xff, 0x4f, 0xff, 0x51), 0],
    [Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3), 0], [ascii("8BPS"), 0]
];

// Formats without a place for a location need no warning.
const harmless = /^image\/(bmp|x-icon|vnd\.microsoft\.icon)$/;

export interface CleanedFile {
    file: File;
    // The sender should know that a location may still be in there.
    mayHoldLocation: boolean;
}

// The upload, its size and its digest are those of the result. An attempt that is repeated
// must send the same bytes, so do this once, when the file enters the draft.
export async function cleanFile(file: File): Promise<CleanedFile> {
    const type = file.type.toLowerCase();
    let mayHoldLocation = /^(image|video)\//.test(type) && !harmless.test(type);
    let content: Bytes | undefined;
    try {
        const start = new Uint8Array(await file.slice(0, 16).arrayBuffer());
        mayHoldLocation ||= uncleanable.some(([bytes, at]) => startsWith(start, bytes, at));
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
