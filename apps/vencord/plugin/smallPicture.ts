// A picture for an emoji, a sticker or a role icon, small enough for the host. Only the
// pixels are sent. Metadata and everything else of the file stay on this computer.
import { readAttachmentFile } from "./attachment";

// Files that somebody chooses. Nothing of the file itself is sent. These only spare this computer: a small
// file can unpack to gigabytes. Large phone photos have 108 million pixels.
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_PIXELS = 120_000_000;

// An image element reads the sides without unpacking the pixels.
export async function pixelsOf(file: Blob) {
    const image = new Image(), url = URL.createObjectURL(file);
    try {
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = reject;
            image.src = url;
        });
        return image.naturalWidth * image.naturalHeight;
    } finally {
        URL.revokeObjectURL(url);
    }
}

// What the host stores of an emoji or a role icon.
const SIDE = 128;
export const pictureTypes = ["image/png", "image/jpeg", "image/webp"];

const ascii = (bytes: Uint8Array, at: number, text: string) => Array.from(text).every((char, index) => bytes[at + index] === char.charCodeAt(0));

// By the content, because a name or a type can be wrong.
export function animated(bytes: Uint8Array) {
    if (ascii(bytes, 0, "GIF8")) return true;
    if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) return ascii(bytes, 12, "VP8X") && !!(bytes[20] & 2);
    if (!ascii(bytes, 1, "PNG")) return false;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 8; at + 8 <= bytes.length && !ascii(bytes, at + 4, "IDAT"); at += data.getUint32(at) + 12) if (ascii(bytes, at + 4, "acTL")) return true;
    return false;
}

async function shrink(file: Blob, side: number) {
    const picture = await createImageBitmap(file);
    try {
        const scale = Math.min(1, side / Math.max(picture.width, picture.height));
        const width = Math.max(1, Math.round(picture.width * scale)), height = Math.max(1, Math.round(picture.height * scale));
        const canvas = new OffscreenCanvas(width, height), context = canvas.getContext("2d")!;
        context.imageSmoothingQuality = "high";
        context.drawImage(picture, 0, 0, width, height);
        return await readAttachmentFile(await canvas.convertToBlob({ type: "image/png" }));
    } finally {
        picture.close();
    }
}

export async function smallPicture(file: File, side = SIDE): Promise<{ data: string; } | { problem: string; }> {
    if (file.size > MAX_FILE_BYTES) return { problem: "Choose a picture of at most 20 MB." };
    const moves = file.type === "image/gif" || animated(new Uint8Array(await file.arrayBuffer()));
    if (moves) return { problem: "Animated pictures and GIFs can’t be used here. Choose a PNG, JPEG or WebP picture that doesn’t move." };
    if (!pictureTypes.includes(file.type)) return { problem: "Choose a PNG, JPEG or WebP picture." };
    const pixels = await pixelsOf(file).catch(() => 0);
    if (pixels > MAX_PIXELS) return { problem: "This picture has too many pixels. Choose one of at most 120 megapixels." };
    const data = pixels ? await shrink(file, side).catch(() => undefined) : undefined;
    return data ? { data } : { problem: "This picture couldn’t be opened. Choose another one." };
}
