const imageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
type ImageType = typeof imageTypes[number];
type Dimensions = { width: number; height: number; };
type Animation = Dimensions & { frames: number; };

const MAX_EDGE = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;
// An animation decodes its frames again and again while it plays. This is for one round.
const MAX_FRAMES = 2000;
const MAX_ANIMATION_PIXELS = 16 * MAX_PIXELS;

function isStillType(type: string): type is ImageType {
    return imageTypes.some(value => value === type);
}

export function isPreviewableImage(type: string) {
    return type === "image/gif" || isStillType(type);
}

function pngCanvas(data: DataView): Dimensions | undefined {
    if (data.byteLength < 45 || data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a ||
        data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) return;
    return { width: data.getUint32(16), height: data.getUint32(20) };
}

function pngSize(data: DataView): Dimensions | undefined {
    const canvas = pngCanvas(data);
    if (!canvas) return;
    // APNG declares animation before the first image-data chunk.
    for (let offset = 33; offset + 12 <= data.byteLength;) {
        const length = data.getUint32(offset);
        const type = data.getUint32(offset + 4);
        const next = offset + 12 + length;
        if (next > data.byteLength || type === 0x6163544c) return;
        if (type === 0x49444154) return canvas;
        if (type === 0x49454e44) return;
        offset = next;
    }
}

function jpegSize(data: DataView): Dimensions | undefined {
    if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8) return;
    for (let offset = 2; offset + 4 <= data.byteLength;) {
        if (data.getUint8(offset++) !== 0xff) return;
        let type = data.getUint8(offset++);
        while (type === 0xff && offset < data.byteLength) type = data.getUint8(offset++);
        if (type === 0 || (type >= 0xd0 && type <= 0xda) || offset + 2 > data.byteLength) return;
        const length = data.getUint16(offset);
        if (length < 2 || offset + length > data.byteLength) return;
        // Frame markers carry dimensions. DHT, JPG and DAC do not.
        if (type >= 0xc0 && type <= 0xcf && type !== 0xc4 && type !== 0xc8 && type !== 0xcc) {
            if (length < 8) return;
            return { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
        }
        offset += length;
    }
}

function isWebp(data: DataView) {
    return data.byteLength >= 20 && data.getUint32(0) === 0x52494646 &&
        data.getUint32(4, true) === data.byteLength - 8 && data.getUint32(8) === 0x57454250;
}

function webpCanvas(data: DataView, payload: number): Dimensions {
    return {
        width: (data.getUint32(payload + 4, true) & 0xffffff) + 1,
        height: (data.getUint32(payload + 6, true) >>> 8) + 1
    };
}

function webpSize(data: DataView): Dimensions | undefined {
    if (!isWebp(data)) return;
    let canvas: Dimensions | undefined;
    let frame: Dimensions | undefined;
    let offset = 12;
    while (offset + 8 <= data.byteLength) {
        const type = data.getUint32(offset);
        const length = data.getUint32(offset + 4, true);
        const payload = offset + 8;
        const next = payload + length + (length % 2);
        if (next > data.byteLength || type === 0x414e494d || type === 0x414e4d46) return;
        if (type === 0x56503858) {
            // An extended WebP canvas must describe a single static frame.
            if (offset !== 12 || length !== 10 || (data.getUint8(payload) & 2)) return;
            canvas = webpCanvas(data, payload);
        } else if (type === 0x56503820) {
            if (frame || length < 10 || (data.getUint8(payload) & 1) ||
                data.getUint16(payload + 3) !== 0x9d01 || data.getUint8(payload + 5) !== 0x2a) return;
            frame = {
                width: data.getUint16(payload + 6, true) & 0x3fff,
                height: data.getUint16(payload + 8, true) & 0x3fff
            };
        } else if (type === 0x5650384c) {
            if (frame || length < 5 || data.getUint8(payload) !== 0x2f) return;
            const bits = data.getUint32(payload + 1, true);
            if (bits >>> 29) return;
            frame = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
        }
        offset = next;
    }
    if (offset !== data.byteLength || !frame ||
        (canvas && (canvas.width !== frame.width || canvas.height !== frame.height))) return;
    return frame;
}

const measure = {
    "image/png": pngSize,
    "image/jpeg": jpegSize,
    "image/webp": webpSize
};

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const fits = ({ width, height }: Dimensions) => width <= MAX_EDGE && height <= MAX_EDGE && width * height <= MAX_PIXELS;

// Still pictures only.
export function imagePreviewSize(bytes: Uint8Array, type: string): Dimensions {
    const bounds = isStillType(type) && measure[type](view(bytes));
    if (!bounds || bounds.width < 1 || bounds.height < 1 || !fits(bounds)) throw new Error("Unsupported image preview");
    return bounds;
}

// The readers below count the frames of an animation without decoding one. They stop at the first
// frame above the limit. Anything cut off, empty or outside the canvas is no animation to them.
function inside(canvas: Dimensions, x: number, y: number, width: number, height: number) {
    return width > 0 && height > 0 && x + width <= canvas.width && y + height <= canvas.height;
}

function gifAnimation(data: DataView): Animation | undefined {
    if (data.byteLength < 13 || data.getUint32(0) !== 0x47494638 ||
        (data.getUint16(4) !== 0x3761 && data.getUint16(4) !== 0x3961)) return;
    const canvas = { width: data.getUint16(6, true), height: data.getUint16(8, true) };
    const colors = (flags: number) => flags & 0x80 ? 3 << (flags & 7) + 1 : 0;
    // Behind the last of the blocks that start here, each with its length in front.
    function blocks(at: number) {
        while (at < data.byteLength && data.getUint8(at) !== 0) at += 1 + data.getUint8(at);
        return at + 1;
    }
    let frames = 0;
    let at = 13 + colors(data.getUint8(10));
    while (at < data.byteLength) {
        const kind = data.getUint8(at);
        if (kind === 0x3b) return frames ? { ...canvas, frames } : undefined;
        if (kind === 0x21) at = blocks(at + 2);
        else if (kind === 0x2c && at + 10 <= data.byteLength && inside(canvas, data.getUint16(at + 1, true),
            data.getUint16(at + 3, true), data.getUint16(at + 5, true), data.getUint16(at + 7, true))) {
            if (++frames > MAX_FRAMES) return { ...canvas, frames };
            at = blocks(at + 11 + colors(data.getUint8(at + 9)));
        } else return;
    }
    // Some programs leave out the last byte. Chromium shows such a file, and every frame was counted.
    if (at === data.byteLength && frames) return { ...canvas, frames };
}

function pngAnimation(data: DataView): Animation | undefined {
    const canvas = pngCanvas(data);
    if (!canvas) return;
    let announced: number | undefined;
    let frames = 0;
    for (let offset = 33; offset + 12 <= data.byteLength;) {
        const length = data.getUint32(offset);
        const type = data.getUint32(offset + 4);
        const next = offset + 12 + length;
        if (next > data.byteLength) return;
        if (type === 0x6163544c) {
            if (announced !== undefined || length !== 8) return;
            announced = data.getUint32(offset + 8);
        } else if (type === 0x49444154 && announced === undefined) {
            return;
        } else if (type === 0x6663544c) {
            if (length !== 26 || !inside(canvas, data.getUint32(offset + 20), data.getUint32(offset + 24),
                data.getUint32(offset + 12), data.getUint32(offset + 16))) return;
            if (++frames > MAX_FRAMES) return { ...canvas, frames };
        } else if (type === 0x49454e44) {
            return frames && frames === announced ? { ...canvas, frames } : undefined;
        }
        offset = next;
    }
}

function webpAnimation(data: DataView): Animation | undefined {
    if (!isWebp(data) || data.byteLength < 30 || data.getUint32(12) !== 0x56503858 ||
        data.getUint32(16, true) !== 10 || !(data.getUint8(20) & 2)) return;
    const canvas = webpCanvas(data, 20);
    const uint24 = (at: number) => data.getUint16(at, true) | data.getUint8(at + 2) << 16;
    let frames = 0;
    let offset = 30;
    while (offset + 8 <= data.byteLength) {
        const length = data.getUint32(offset + 4, true);
        const payload = offset + 8;
        const next = payload + length + (length % 2);
        if (next > data.byteLength) return;
        if (data.getUint32(offset) === 0x414e4d46) {
            if (length < 16 || !inside(canvas, uint24(payload) * 2, uint24(payload + 3) * 2,
                uint24(payload + 6) + 1, uint24(payload + 9) + 1)) return;
            if (++frames > MAX_FRAMES) return { ...canvas, frames };
        }
        offset = next;
    }
    return offset === data.byteLength && frames ? { ...canvas, frames } : undefined;
}

const animations: Partial<Record<string, (data: DataView) => Animation | undefined>> = {
    "image/gif": gifAnimation,
    "image/png": pngAnimation,
    "image/webp": webpAnimation
};

// A picture for the chat, still or animated. Undefined if playing it would cost too much.
export function picturePreview(bytes: Uint8Array, type: string): Dimensions & { animated: boolean; } | undefined {
    const animation = animations[type]?.(view(bytes));
    if (!animation) return { ...imagePreviewSize(bytes, type), animated: false };
    const { width, height, frames } = animation;
    if (frames > MAX_FRAMES || !fits(animation) || width * height * frames > MAX_ANIMATION_PIXELS) return;
    return { width, height, animated: frames > 1 };
}
