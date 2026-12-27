import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";

import { cleanFile, exifOrientation, withoutMetadata } from "../plugin/imageMetadata.ts";

const SECRET = "Example Street 12, taken by Example Person";
const u16 = value => { const out = Buffer.alloc(2); out.writeUInt16BE(value); return out; };
const u32 = value => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; };
const u32le = value => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };
const bytes = (...parts) => Buffer.concat(parts.map(part => Buffer.from(part, typeof part === "string" ? "latin1" : undefined)));
const clean = input => { const out = withoutMetadata(new Uint8Array(input)); return out && Buffer.from(out); };

// Orientation, a description and a GPS directory, in either byte order.
function exif(orientation, { type = 3, little = true } = {}) {
    const out = Buffer.alloc(8 + 2 + 3 * 12 + 4);
    const w16 = (value, at) => little ? out.writeUInt16LE(value, at) : out.writeUInt16BE(value, at);
    const w32 = (value, at) => little ? out.writeUInt32LE(value, at) : out.writeUInt32BE(value, at);
    out.write(little ? "II" : "MM");
    w16(42, 2);
    w32(8, 4);
    w16(3, 8);
    const entries = [[0x010e, 2, SECRET.length, out.length], [0x0112, type, 1, orientation], [0x8825, 4, 1, 8]];
    entries.forEach(([tag, kind, count, value], index) => {
        const at = 10 + index * 12;
        w16(tag, at);
        w16(kind, at + 2);
        w32(count, at + 4);
        if (kind === 3) w16(value, at + 8);
        else w32(value, at + 8);
    });
    return bytes(out, SECRET);
}
const turned = orientation => Buffer.from("4d4d002a0000000800010112000300000001" + "00" + orientation.toString(16).padStart(2, "0") +
    "000000000000", "hex");

const segment = (marker, content) => bytes([0xff, marker], u16(content.length + 2), content);
const jfif = "JFIF\0\x01\x02\x01\0\x48\0\x48";
const tables = [segment(0xdb, Buffer.alloc(65, 1)), segment(0xc2, Buffer.alloc(9, 2)), segment(0xc4, Buffer.alloc(20, 3))];
const adobe = segment(0xee, "Adobe\0\x64\0\0\0\0\x01");
const icc = segment(0xe2, "ICC_PROFILE\0\x01\x01profile");
const scan = (...data) => bytes(segment(0xda, Buffer.alloc(6, 4)), data);
const pixels = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd7, 0x00];
const jpegWith = (...metadata) => bytes([0xff, 0xd8], segment(0xe0, jfif + "\0\0"), ...metadata, icc, adobe, ...tables,
    scan(...pixels), scan(...pixels), [0xff, 0xd9]);

const chunk = (name, content) => bytes(u32(content.length), name, content, u32(crc32(bytes(name, content))));
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const ihdr = chunk("IHDR", Buffer.from("00000008000000080802000000", "hex"));
const pngWith = (before, after = []) => bytes(PNG, ihdr, ...before, chunk("iCCP", "p\0\0x"), chunk("acTL", Buffer.alloc(8)),
    chunk("IDAT", "pixels"), ...after, chunk("fdAT", "frame"), chunk("IEND", ""));

const riff = (name, content) => bytes(name, u32le(content.length), content, Buffer.alloc(content.length % 2));
const webp = (...chunks) => { const all = bytes("WEBP", ...chunks); return bytes("RIFF", u32le(all.length), all); };
const vp8x = flags => riff("VP8X", bytes([flags, 0, 0, 0, 7, 0, 0, 7, 0, 0]));
const frame = (...parts) => riff("ANMF", bytes(Buffer.alloc(16, 5), ...parts));

test("a JPEG keeps its picture and loses everything else", () => {
    const input = bytes(jpegWith(
        segment(0xe1, bytes("Exif\0\0", exif(1))), segment(0xe1, "http://ns.adobe.com/xap/1.0/\0" + SECRET),
        segment(0xe2, "MPF\0" + SECRET), segment(0xed, "Photoshop 3.0\0" + SECRET), segment(0xfe, SECRET),
        segment(0xe0, "JFXX\0\x10" + SECRET), segment(0xeb, SECRET), [0xff, 0xff]
    ), jpegWith(segment(0xe1, bytes("Exif\0\0", exif(6)))), SECRET);
    assert.deepEqual(clean(input), jpegWith());

    // The small copy inside the header can show what was cropped away.
    const thumbnail = bytes([0xff, 0xd8], segment(0xe0, jfif + "\x02\x02" + "thumbnail 12"), ...tables, scan(...pixels), [0xff, 0xd9]);
    assert.deepEqual(clean(thumbnail), bytes([0xff, 0xd8], segment(0xe0, jfif + "\0\0"), ...tables, scan(...pixels), [0xff, 0xd9]));

    // A comment between two scans.
    const between = bytes([0xff, 0xd8], ...tables, scan(...pixels), segment(0xfe, SECRET), scan(...pixels), [0xff, 0xd9]);
    assert.deepEqual(clean(between), bytes([0xff, 0xd8], ...tables, scan(...pixels), scan(...pixels), [0xff, 0xd9]));
});

test("a PNG keeps its picture and animation and loses everything else", () => {
    const metadata = [chunk("tEXt", "Comment\0" + SECRET), chunk("iTXt", SECRET), chunk("zTXt", SECRET), chunk("tIME", "1234567"),
        chunk("eXIf", exif(1)), chunk("prVt", SECRET)];
    assert.deepEqual(clean(bytes(pngWith(metadata, metadata), SECRET)), pngWith([]));
});

test("a WebP keeps its picture and animation and loses everything else", () => {
    const [alpha, lossy, profile] = [riff("ALPH", "abc"), riff("VP8 ", "pixels!"), riff("ICCP", "profile")];
    const metadata = [riff("EXIF", exif(1)), riff("XMP ", SECRET), riff("PRIV", SECRET)];
    assert.deepEqual(clean(bytes(webp(vp8x(0x3c), profile, alpha, lossy, ...metadata), SECRET)), webp(vp8x(0x30), profile, alpha, lossy));
    const animation = riff("ANIM", "\0\0\0\0\0\0");
    assert.deepEqual(clean(webp(vp8x(0x1e), animation, frame(alpha, lossy, riff("PRIV", SECRET)), frame(lossy), ...metadata)),
        webp(vp8x(0x12), animation, frame(alpha, lossy), frame(lossy)));
    // The simple form has no place for metadata, but data can follow.
    assert.deepEqual(clean(bytes(webp(lossy), SECRET)), webp(lossy));
    assert.deepEqual(clean(webp(riff("VP8L", "x"), riff("EXIF", exif(1)))), webp(riff("VP8L", "x")));
});

test("the orientation stays, and nothing else of the EXIF data", () => {
    const lossy = riff("VP8 ", "pixels!");
    for (let orientation = 2; orientation <= 8; orientation++) {
        for (const data of [exif(orientation), exif(orientation, { little: false }), exif(orientation, { type: 4 })]) {
            const only = turned(orientation);
            assert.equal(exifOrientation(only), orientation);
            assert.deepEqual(clean(jpegWith(segment(0xe1, bytes("Exif\0\0", data)))),
                bytes([0xff, 0xd8], segment(0xe1, bytes("Exif\0\0", only)), jpegWith().subarray(2)));
            const png = bytes(PNG, ihdr, chunk("eXIf", only), pngWith([]).subarray(PNG.length + ihdr.length));
            assert.deepEqual(clean(pngWith([chunk("eXIf", data)])), png);
            assert.deepEqual(clean(pngWith([], [chunk("eXIf", data)])), png);
            for (const stored of [data, bytes("Exif\0\0", data)]) {
                assert.deepEqual(clean(webp(vp8x(0x08), lossy, riff("EXIF", stored))), webp(vp8x(0x08), lossy, riff("EXIF", only)));
            }
        }
    }
    // The first one counts.
    const [six, one] = [6, 1].map(value => segment(0xe1, bytes("Exif\0\0", exif(value))));
    assert.equal(exifOrientation(clean(jpegWith(six, one)).subarray(6)), 6);
    assert.deepEqual(clean(jpegWith(one, six)), jpegWith());
    for (const wrong of [0, 9, 262]) assert.deepEqual(clean(jpegWith(segment(0xe1, bytes("Exif\0\0", exif(wrong))))), jpegWith());
    for (let length = 0; length < 30; length++) assert.equal(exifOrientation(exif(6).subarray(0, length)), 1);
});

test("a file that is not built as expected is not touched", () => {
    const jpeg = jpegWith(), png = pngWith([]), picture = webp(vp8x(0), riff("VP8 ", "pixels!"));
    for (const whole of [jpeg, png, picture]) {
        for (let length = 0; length < whole.length; length++) assert.equal(clean(whole.subarray(0, length)), undefined, `${length}`);
    }
    for (const input of [
        "", "hello", "GIF89a", SECRET,
        bytes([0xff, 0xd8, 0xff, 0x01], SECRET),
        bytes([0xff, 0xd8], segment(0xf0, SECRET), jpeg.subarray(2)),
        bytes([0xff, 0xd8], [0xff, 0xdb, 0, 1], jpeg.subarray(2)),
        bytes([0xff, 0xd8], [0x00], jpeg.subarray(2)),
        // A chunk that no reader may ignore.
        pngWith([chunk("PRVT", SECRET)]), pngWith([ihdr]), bytes(PNG, png.subarray(PNG.length + ihdr.length)),
        webp(vp8x(0), frame().subarray(0, 20)), webp(vp8x(0), vp8x(0)), webp(riff("PRIV", SECRET)), webp(riff("VP8X", "short"))
    ]) assert.equal(clean(bytes(input)), undefined);
});

test("damaged files end without an error, and cleaning twice changes nothing", () => {
    let state = 1;
    const random = below => (state = Math.imul(state, 1_664_525) + 1_013_904_223 >>> 0) % below;
    const lossy = riff("VP8 ", "pixels!");
    const samples = [
        jpegWith(segment(0xe1, bytes("Exif\0\0", exif(6))), segment(0xfe, SECRET)), pngWith([chunk("eXIf", exif(3)), chunk("tEXt", SECRET)]),
        webp(vp8x(0x0a), riff("ANIM", "123456"), frame(lossy), riff("EXIF", exif(8)))
    ];
    let cleaned = 0;
    for (let round = 0; round < 20_000; round++) {
        const input = Buffer.from(samples[round % 3]);
        for (let change = random(4); change >= 0; change--) input[random(input.length)] = random(3) ? random(256) : 0xff;
        const output = clean(input);
        if (!output) continue;
        cleaned++;
        assert.ok(output.length <= input.length + 48);
        assert.deepEqual(clean(output), output);
    }
    assert.ok(cleaned > 5_000, `${cleaned}`);
});

test("a chosen file is cleaned by its content, and the sender hears when it is not", async () => {
    const make = (content, name, type) => new File([content], name, { type, lastModified: 5 });
    const photo = jpegWith(segment(0xe1, bytes("Exif\0\0", exif(1))));
    for (const type of ["image/jpeg", "image/png", "text/plain", ""]) {
        const { file, mayHoldLocation } = await cleanFile(make(photo, "a photo.jpg", type));
        assert.deepEqual([file.name, file.type, file.lastModified, mayHoldLocation], ["a photo.jpg", type, 5, false]);
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), jpegWith());
    }
    for (const [content, type, expected] of [
        [photo.subarray(0, 60), "image/jpeg", true], [photo.subarray(0, 60), "", true],
        ["\0\0\0\x18ftypheic", "image/heic", true], ["\0\0\0\x18ftypisom", "video/mp4", true], ["II*\0", "image/tiff", true],
        ["GIF89a", "image/gif", false], ["hello", "text/plain", false], ["%PDF", "application/pdf", false]
    ]) {
        const chosen = make(content, "file", type);
        const { file, mayHoldLocation } = await cleanFile(chosen);
        assert.equal(file, chosen);
        assert.equal(mayHoldLocation, expected, type);
    }
    const gone = { name: "gone.png", type: "image/png", slice: () => ({ arrayBuffer: async () => { throw new Error("gone"); } }) };
    assert.deepEqual(await cleanFile(gone), { file: gone, mayHoldLocation: true });
});
