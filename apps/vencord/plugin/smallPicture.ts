// A picture for an emoji, a sticker, a role icon or the banner, small enough for the host. Only the
// pixels are sent. Metadata and everything else of the file stay on this computer.
import { readAttachmentFile } from "./attachment";
import { type BannerPicture, MAX_LARGE_BYTES, MAX_PICTURE_SIDE } from "./expressions";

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

// The part of the picture from `x` and `y` on, no larger than `side`.
function draw(picture: ImageBitmap, [x, y, width, height]: number[], side: number) {
    const scale = Math.min(1, side / Math.max(width, height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))), context = canvas.getContext("2d")!;
    context.imageSmoothingQuality = "high";
    context.drawImage(picture, x, y, width, height, 0, 0, canvas.width, canvas.height);
    return canvas;
}

async function open<T>(file: Blob, use: (picture: ImageBitmap) => Promise<T>) {
    const picture = await createImageBitmap(file);
    try {
        return await use(picture);
    } finally {
        picture.close();
    }
}
const encode = async (canvas: OffscreenCanvas, type: BannerPicture["type"] = "image/png") => readAttachmentFile(await canvas.convertToBlob({ type, quality: 0.9 }));

// Why this file cannot be used, before its pixels are unpacked.
async function problemOf(file: File) {
    if (file.size > MAX_FILE_BYTES) return "Choose a picture of at most 20 MB.";
    if (file.type === "image/gif" || animated(new Uint8Array(await file.arrayBuffer()))) {
        return "Animated pictures and GIFs can’t be used here. Choose a PNG, JPEG or WebP picture that doesn’t move.";
    }
    if (!pictureTypes.includes(file.type)) return "Choose a PNG, JPEG or WebP picture.";
    const pixels = await pixelsOf(file).catch(() => 0);
    if (pixels > MAX_PIXELS) return "This picture has too many pixels. Choose one of at most 120 megapixels.";
    return pixels ? undefined : unopened;
}
const unopened = "This picture couldn’t be opened. Choose another one.";

export async function smallPicture(file: File, side = SIDE): Promise<{ data: string; } | { problem: string; }> {
    const problem = await problemOf(file);
    if (problem) return { problem };
    const data = await open(file, picture => encode(draw(picture, [0, 0, picture.width, picture.height], side))).catch(() => undefined);
    return data ? { data } : { problem: unopened };
}

// The shape of Discord's banner.
const WIDE = 16 / 9;

// The middle of the picture. A photo that is too large as a PNG goes out as a JPEG.
export async function widePicture(file: File): Promise<{ picture: BannerPicture; } | { problem: string; }> {
    const problem = await problemOf(file);
    if (problem) return { problem };
    const picture = await open(file, async opened => {
        const width = Math.min(opened.width, opened.height * WIDE), height = Math.min(opened.height, opened.width / WIDE);
        const canvas = draw(opened, [(opened.width - width) / 2, (opened.height - height) / 2, width, height], MAX_PICTURE_SIDE);
        const data = await encode(canvas);
        return data.length <= 4 * Math.ceil(MAX_LARGE_BYTES / 3) ? { type: "image/png" as const, data } : { type: "image/jpeg" as const, data: await encode(canvas, "image/jpeg") };
    }).catch(() => undefined);
    return picture ? { picture } : { problem: unopened };
}
