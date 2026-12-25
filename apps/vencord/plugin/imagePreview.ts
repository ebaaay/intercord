const imageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
type ImageType = typeof imageTypes[number];
type Dimensions = { width: number; height: number; };

const MAX_EDGE = 8192;
const MAX_PIXELS = 16 * 1024 * 1024;

export function isPreviewableImage(type: string): type is ImageType {
    return imageTypes.some(value => value === type);
}

function pngSize(data: DataView): Dimensions | undefined {
    if (data.byteLength < 45 || data.getUint32(0) !== 0x89504e47 || data.getUint32(4) !== 0x0d0a1a0a ||
        data.getUint32(8) !== 13 || data.getUint32(12) !== 0x49484452) return;
    const width = data.getUint32(16);
    const height = data.getUint32(20);
    // APNG declares animation before the first image-data chunk.
    for (let offset = 33; offset + 12 <= data.byteLength;) {
        const length = data.getUint32(offset);
        const type = data.getUint32(offset + 4);
        const next = offset + 12 + length;
        if (next > data.byteLength || type === 0x6163544c) return;
        if (type === 0x49444154) return { width, height };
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

function webpSize(data: DataView): Dimensions | undefined {
    if (data.byteLength < 20 || data.getUint32(0) !== 0x52494646 ||
        data.getUint32(4, true) !== data.byteLength - 8 || data.getUint32(8) !== 0x57454250) return;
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
            canvas = {
                width: (data.getUint32(payload + 4, true) & 0xffffff) + 1,
                height: (data.getUint32(payload + 6, true) >>> 8) + 1
            };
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

export function imagePreviewSize(bytes: Uint8Array, type: string): Dimensions {
    const bounds = isPreviewableImage(type) && measure[type](new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (!bounds || bounds.width < 1 || bounds.height < 1 || bounds.width > MAX_EDGE ||
        bounds.height > MAX_EDGE || bounds.width * bounds.height > MAX_PIXELS) {
        throw new Error("Unsupported image preview");
    }
    return bounds;
}
