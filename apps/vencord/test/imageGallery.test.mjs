import assert from "node:assert/strict";
import test from "node:test";

import { imagePreviewSize, isPreviewableImage, picturePreview } from "../plugin/imagePreview.ts";
import { createRuntime } from "./componentRuntime.mjs";

function png(width, height, animated = false) {
    const header = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000080600000000000000", "hex");
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    const data = Buffer.from("000000004944415400000000", "hex");
    return animated ? Buffer.concat([header, Buffer.from("000000086163544c000000010000000000000000", "hex"), data]) :
        Buffer.concat([header, data]);
}

function jpeg(width, height) {
    const header = Buffer.from("ffd8ffe000040000ffc20008080000000000", "hex");
    header.writeUInt16BE(height, 13);
    header.writeUInt16BE(width, 15);
    return header;
}

function webp(width, height) {
    const header = Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex");
    header.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
    return header;
}

test("gallery preflight recognizes static raster headers and bounds dimensions", () => {
    for (const [make, type] of [[png, "image/png"], [jpeg, "image/jpeg"], [webp, "image/webp"]]) {
        assert.equal(isPreviewableImage(type), true);
        const landscape = make(1920, 1080);
        assert.deepEqual(imagePreviewSize(landscape, type), { width: 1920, height: 1080 });
        assert.throws(() => imagePreviewSize(landscape.subarray(0, 14), type), /Unsupported image/);
        assert.throws(() => imagePreviewSize(make(8192, 8192), type), /Unsupported image/);
    }
    assert.throws(() => imagePreviewSize(png(10, 10, true), "image/png"), /Unsupported image/);
    assert.throws(() => imagePreviewSize(png(10, 10), "image/jpeg"), /Unsupported image/);
    assert.throws(() => imagePreviewSize(Buffer.from("<svg/>"), "image/png"), /Unsupported image/);
    assert.equal(isPreviewableImage("image/svg+xml"), false);
});

const [u16, u32] = [2, 4].map(size => (...values) => Buffer.concat(values.map(value => {
    const bytes = Buffer.alloc(size);
    bytes.writeUIntLE(value, 0, size);
    return bytes;
})));
const times = (count, part) => Array.from({ length: count }, () => part);
const joined = parts => Buffer.concat(parts.flat());
const gifFrame = (x, y, width, height) => joined([Buffer.of(0x2c), u16(x, y, width, height), Buffer.from("000202440100", "hex")]);
const gif = (width, height, ...parts) => joined([Buffer.from("GIF89a"), u16(width, height), Buffer.from("800000ff00000000ff", "hex"), ...parts, Buffer.from(";")]);
const chunk = (name, ...values) => {
    const body = Buffer.concat(values.map(value => u32(value).swap32()));
    return Buffer.concat([u32(body.length).swap32(), Buffer.from(name), body, Buffer.alloc(4)]);
};
// The last two bytes say how the frame is drawn.
const pngFrame = (x, y, width, height) => {
    const frame = chunk("fcTL", 0, width, height, x, y, 0, 0);
    frame.writeUInt32BE(26);
    return frame.subarray(0, -2);
};
const apng = (width, height, announced, ...parts) => joined([png(width, height).subarray(0, 33), chunk("acTL", announced, 0), ...parts, chunk("IEND")]);
const u24 = (...values) => Buffer.concat(values.map(value => u32(value).subarray(0, 3)));
const riff = (name, ...parts) => joined([Buffer.from(name), u32(joined(parts).length), ...parts]);
const webpFrame = (x, y, width, height) => riff("ANMF", u24(x / 2, y / 2, width - 1, height - 1, 100), Buffer.of(0));
const animatedWebp = (width, height, ...parts) => riff("RIFF", Buffer.from("WEBP"), riff("VP8X", Buffer.of(2, 0, 0, 0), u24(width - 1, height - 1)), ...parts);
const animated = {
    "image/gif": { make: gif, frame: gifFrame },
    "image/png": { make: (width, height, ...parts) => apng(width, height, parts.flat().length, ...parts), frame: pngFrame },
    "image/webp": { make: animatedWebp, frame: webpFrame }
};

test("an animation is measured from its structure, and one that costs too much is not shown", () => {
    for (const [type, { make, frame }] of Object.entries(animated)) {
        assert.equal(isPreviewableImage(type), true);
        const read = (width, height, count, part = frame(0, 0, 1, 1)) => picturePreview(make(width, height, times(count, part)), type);
        assert.deepEqual(read(20, 10, 3, frame(2, 4, 18, 6)), { width: 20, height: 10, animated: true }, type);
        assert.deepEqual(read(20, 10, 1), { width: 20, height: 10, animated: false }, type);
        assert.deepEqual(read(20, 10, 2000), { width: 20, height: 10, animated: true }, type);
        assert.equal(read(20, 10, 2001), undefined, type);
        // 256 Mi pixels in one round, whatever part of the canvas each frame changes.
        assert.ok(read(1024, 1024, 256), type);
        assert.equal(read(1024, 1024, 257), undefined, type);
        assert.equal(read(8193, 1, 2), undefined, type);
        assert.equal(read(8192, 4096, 2), undefined, type);
        // The pictures of a community and of its members stay still.
        assert.throws(() => imagePreviewSize(make(20, 10, times(2, frame(0, 0, 1, 1))), type), /Unsupported image/);
    }
});

test("a hostile animation is refused, and quickly", () => {
    const refused = (bytes, type, why) => assert.throws(() => picturePreview(bytes, type), /Unsupported image/, type + ": " + why);
    for (const [type, { make, frame }] of Object.entries(animated)) {
        const whole = make(20, 10, times(2, frame(0, 0, 20, 10)));
        // A GIF may end after any whole frame, because its last byte is often missing.
        const ends = type === "image/gif" ? [1, 2].map(count => make(20, 10, times(count, frame(0, 0, 20, 10))).length - 1) : [];
        for (let length = 0; length < whole.length; length++) {
            const cut = whole.subarray(0, length), count = ends.indexOf(length) + 1;
            if (count) assert.deepEqual(picturePreview(cut, type), { width: 20, height: 10, animated: count > 1 }, "cut at " + length);
            else refused(cut, type, "cut at " + length);
        }
        refused(make(20, 10), type, "no frame");
        for (const part of [[2, 0, 20, 10], [0, 2, 20, 10], [0, 0, 21, 10], [0, 0, 20, 11]]) refused(make(20, 10, times(2, frame(...part))), type, "frame " + part);
        assert.equal(picturePreview(make(1, 1, times(200_000, frame(0, 0, 1, 1))), type), undefined);
    }
    for (const type of ["image/gif", "image/png"]) {
        const { make, frame } = animated[type];
        for (const [width, height] of [[0, 10], [20, 0], [0, 0]]) {
            refused(make(width, height, times(2, frame(0, 0, width, height))), type, "empty canvas");
            refused(make(20, 10, times(2, frame(0, 0, width, height))), type, "empty frame");
        }
    }
    const frames = times(2, gifFrame(0, 0, 1, 1)), [first, second] = times(2, pngFrame(0, 0, 1, 1));
    refused(Buffer.concat([gif(1, 1, frames).subarray(0, -1), Buffer.of(0x21, 0xfe), Buffer.alloc(8 * 1024 * 1024, 1)]), "image/gif", "blocks without an end");
    refused(gif(1, 1, frames, Buffer.of(0x55)), "image/gif", "unknown block");
    refused(Buffer.concat([Buffer.from("GIF88a"), gif(1, 1, frames).subarray(6)]), "image/gif", "unknown version");
    refused(apng(1, 1, 1_000_000, first, second), "image/png", "more frames announced");
    refused(apng(1, 1, 1, first, second), "image/png", "fewer frames announced");
    refused(apng(1, 1, 2, chunk("acTL", 2, 0), first, second), "image/png", "announced twice");
    const long = animatedWebp(1, 1, times(2, webpFrame(0, 0, 1, 1)));
    long.writeUInt32LE(0xffffffff, 34);
    refused(long, "image/webp", "endless frame");
    refused(gif(1, 1, frames), "image/png", "another format");
});

function image(name, bytes = png(24, 18)) {
    return { id: name, filename: name + ".png", contentType: "image/png", size: bytes.length, sha256: "sha-" + name, data: bytes.toString("base64") };
}

// A chat with an element for every picture. scroll() says how far each one is from the reader.
function chat({ setting = { useSetting: () => true }, play = setting, motion = {}, load, drawable = true } = {}) {
    const urls = [], revoked = [], opened = [], closed = [], downloads = [], asked = [], timers = [], observers = new Set(), keys = new Set(), elements = new Map(), watched = new Set();
    let focused = 0, limited = 0;
    class IntersectionObserver {
        constructor(report, { rootMargin }) {
            Object.assign(this, { report, margin: parseInt(rootMargin) });
            observers.add(this);
        }
        observe(element) { this.element = element; }
        disconnect() { observers.delete(this); }
    }
    const ui = createRuntime({
        globals: {
            IntersectionObserver, Blob, atob, window: { innerHeight: 500 },
            OffscreenCanvas: class {
                getContext() { return { drawImage() {} }; }
                async convertToBlob() { return new Blob(["first frame"], { type: "image/png" }); }
            },
            createImageBitmap: async () => await drawable ? { close() {} } : Promise.reject(new Error("InvalidStateError")), setTimeout: run => timers.push(run),
            URL: {
                createObjectURL: blob => urls.push(blob) && "blob:" + (urls.length - 1),
                revokeObjectURL: url => revoked.push(url)
            },
            document: {
                addEventListener: (_type, run) => keys.add(run), removeEventListener: (_type, run) => keys.delete(run),
                createElement: () => ({ click() { downloads.push(this.download); } })
            }
        },
        commit(_tree, all) {
            const boxes = all(({ props }) => props.className === "ic-picture");
            for (const [index, { props }] of boxes.entries()) {
                if (!elements.has(index)) elements.set(index, { at: 0, closest: () => ({}), getBoundingClientRect() { return { top: this.at, bottom: this.at }; } });
                props.ref.current ??= elements.get(index);
            }
        }
    });
    const { MessageAttachments } = ui.load("MessageAttachments.tsx", "", {
        getUserSettingLazy: (_group, name) => name === "gifAutoPlay" ? play : setting,
        useStateFromStores(stores, read) {
            for (const { name } of stores) watched.add(name);
            return read();
        },
        AccessibilityStore: { name: "motion", get useReducedMotion() { return !!motion.reduced; } }, WindowStore: { name: "window", isFocused: () => !motion.away }, openImageModal: (...args) => opened.push(args), closeModal: key => closed.push(key),
        returnToRow: () => focused++
    });
    const answer = id => {
        asked.push(id);
        return load(id);
    };
    return {
        ui, keys, watched, urls, revoked, opened, closed, downloads, asked, focused: () => focused, limited: () => limited,
        show: files => ui.render(({ files }) => files && ui.element(MessageAttachments, { id: "names", files, load: answer, limitTabs: () => limited++ }), { files }),
        async scroll(...places) {
            places.forEach((at, index) => { elements.get(index).at = at; });
            for (const { report, margin, element } of observers) report([{ isIntersecting: Math.abs(element.at) <= margin }]);
            for (const run of timers.splice(0)) run();
            await ui.settle();
        },
        shown: () => ui.all(({ type }) => type === "img").map(({ props }) => props.src)
    };
}

test("a picture shows by itself, and any other file is a download with its name and size", async () => {
    const files = [image("capture"), { ...image("diagram"), filename: "diagram.svg", contentType: "image/svg+xml", size: 1_536 }];
    const page = chat({ load: async () => files[0] });
    page.show(files);
    assert.equal(page.ui.find("Attachments").props.id, "names");
    assert.equal(page.ui.button("Preview image"), undefined);
    assert.ok(page.ui.button("Download diagram.svg (1.5 KB)"));
    await page.scroll(0);
    assert.deepEqual(page.asked, ["capture"]);
    assert.deepEqual(page.shown(), ["blob:0"]);
    assert.equal(page.urls[0].type, "image/png");
    assert.ok(page.limited() > 0, "a new button must not become another Tab stop");
    page.ui.button("Download capture.png (45 bytes)").props.onClick();
    await page.ui.settle();
    assert.deepEqual(page.downloads, ["capture.png"]);
    assert.equal(page.urls[1].type, "application/octet-stream");
});

test("only pictures near the reader load, two at a time and the nearest first", async () => {
    const answers = new Map();
    const files = ["a", "b", "c", "d"].map(name => image(name));
    const page = chat({ load: id => new Promise(resolve => answers.set(id, () => resolve(files.find(file => file.id === id)))) });
    page.show(files);
    assert.deepEqual(page.asked, []);
    await page.scroll(500, 2000, 10, 300);
    assert.deepEqual(page.asked, ["d", "c"]);
    // The reader moves on before the first picture had its turn.
    await page.scroll(-900, 100, 10, 300);
    answers.get("c")();
    await page.ui.settle();
    assert.deepEqual(page.asked, ["d", "c", "b"]);
    assert.equal(page.shown().length, 1);
});

test("a picture far away or in a closed channel gives its memory back, and a late answer keeps none", async () => {
    let answer;
    const file = image("photo");
    const page = chat({ load: () => new Promise(resolve => { answer = () => resolve(file); }) });
    page.show([file]);
    await page.scroll(0);
    answer();
    await page.scroll(2000);
    assert.deepEqual([page.shown(), page.revoked], [["blob:0"], []]);
    await page.scroll(5000);
    assert.deepEqual([page.shown(), page.revoked], [[], ["blob:0"]]);
    assert.equal(page.ui.all(({ props }) => props.className === "ic-picture").length, 1, "the place stays");
    await page.scroll(0);
    page.show(undefined);
    answer();
    await page.ui.settle();
    assert.equal(page.urls.length, 1);
    // Its size is known now, so the channel opens with the exact place.
    page.show([file]);
    const [box] = page.ui.all(({ props }) => props.className === "ic-picture");
    assert.equal(box.props.style.aspectRatio, "24/18");
});

test("a refused, changed, broken or huge picture says so, can be tried again and stops no other one", async () => {
    const good = image("good");
    const bad = {
        refused: () => Promise.reject(new Error("Access revoked")), changed: async () => ({ ...image("changed"), sha256: "other" }),
        huge: async () => image("huge", png(8192, 8192))
    };
    for (const [name, load] of Object.entries(bad)) {
        let fixed = false;
        const file = image(name, name === "huge" ? png(8192, 8192) : undefined);
        const page = chat({ load: async id => id === "good" ? good : fixed ? file : load() });
        page.show([file, good]);
        await page.scroll(0, 0);
        assert.deepEqual(page.shown(), ["blob:0"], name);
        assert.match(page.ui.text(), new RegExp(`Couldn’t show ${name}.png`));
        assert.ok(page.ui.button(`Download ${name}.png (45 bytes)`));
        fixed = true;
        page.ui.button("Try again").props.onClick();
        await page.scroll(0, 0);
        assert.equal(page.shown().length, name === "huge" ? 1 : 2, name);
    }
    // Good first bytes, but nothing that can be drawn.
    const corrupt = chat({ load: async () => good, drawable: false });
    corrupt.show([good]);
    await corrupt.scroll(0);
    assert.ok(corrupt.ui.button("Try again"));
    assert.equal(corrupt.urls.length, 0);
    const page = chat({ load: async () => good });
    page.show([good]);
    await page.scroll(0);
    page.ui.all(({ type }) => type === "img")[0].props.onError();
    await page.ui.settle();
    assert.ok(page.ui.button("Try again"));
    assert.deepEqual(page.revoked, ["blob:0"]);
});

test("a click opens Discord's viewer with nothing but the local picture, and it closes with the picture", async () => {
    const file = image("photo");
    const page = chat({ load: async () => file });
    page.show([file]);
    const open = () => page.ui.find("Open picture photo.png").props.onClick();
    open();
    assert.equal(page.opened.length, 0, "there is nothing to open yet");
    await page.scroll(0);
    open();
    const [[item, options]] = page.opened;
    assert.deepEqual({ ...item }, { url: "blob:0", width: 24, alt: "photo.png" });
    assert.equal(options.shouldHideMediaOptions, true);
    options.onClose();
    assert.deepEqual([page.focused(), page.keys.size], [1, 0]);
    open();
    for (const key of ["Tab", "Escape"]) for (const run of page.keys) run({ key });
    assert.deepEqual([page.focused(), page.keys.size], [2, 0]);
    // The picture goes away under the open viewer. The next Escape is for somebody else.
    open();
    page.show(undefined);
    assert.deepEqual(page.closed, ["Media Viewer Modal"]);
    assert.deepEqual([page.focused(), page.keys.size], [2, 0]);
});

test("another file under the same ID is not shown as the old picture", async () => {
    const old = image("photo"), other = { ...old, sha256: "f".repeat(64) };
    let answer = old;
    const page = chat({ load: async () => answer });
    page.show([old]);
    await page.scroll(0);
    assert.deepEqual(page.shown(), ["blob:0"]);
    answer = other;
    page.show([other]);
    assert.deepEqual([page.shown(), page.revoked], [[], ["blob:0"]]);
});

test("Discord's setting turns pictures into downloads, and a Discord without it shows them", () => {
    const pictures = setting => {
        const page = chat({ setting });
        page.show([image("photo")]);
        return page.ui.all(({ props }) => props.className === "ic-picture").length;
    };
    assert.equal(pictures({ useSetting: () => false }), 0);
    assert.equal(pictures({ useSetting() { throw new TypeError("undefined"); } }), 1);
});

const moving = { ...image("party", gif(24, 18, times(2, gifFrame(0, 0, 24, 18)))), filename: "party.gif", contentType: "image/gif" };

test("an animation plays by itself only if Discord's setting, its motion setting and the window allow it", async () => {
    const on = { useSetting: () => true };
    for (const [why, options, plays] of [
        ["on", { play: on }, true], ["off", { play: { useSetting: () => false } }, false],
        ["reduced motion", { play: on, motion: { reduced: true } }, false], ["another window", { play: on, motion: { away: true } }, false],
        ["no setting", { play: { useSetting() { throw new TypeError("undefined"); } } }, false]
    ]) {
        const page = chat({ load: async () => moving, ...options });
        page.show([moving]);
        await page.scroll(0);
        assert.deepEqual(page.urls.map(blob => blob.type), ["image/gif", "image/png"]);
        assert.deepEqual(page.shown(), [plays ? "blob:0" : "blob:1"], why);
        assert.deepEqual([...page.watched].sort(), ["motion", "window"], "a change of either must reach the picture at once");
        assert.equal(page.ui.all(({ props }) => props.className === "ic-picture-gif").length, plays ? 0 : 1, why);
        await page.scroll(5000);
        assert.deepEqual(page.revoked, ["blob:0", "blob:1"]);
    }
});

test("a stopped animation plays under the pointer and with keyboard focus, and has the label of a still picture", async () => {
    const page = chat({ load: async () => moving, play: { useSetting: () => false } });
    page.show([moving]);
    await page.scroll(0);
    const act = async (name, visible) => {
        const [box] = page.ui.all(({ props }) => props.className === "ic-picture");
        const { props } = name.startsWith("onMouse") ? box : page.ui.find("Open picture party.gif");
        props[name]({ currentTarget: { matches: selector => selector === ":focus-visible" && visible } });
        await page.ui.settle();
        return page.shown()[0] === "blob:0";
    };
    assert.equal(await act("onMouseEnter"), true);
    assert.equal(await act("onMouseLeave"), false);
    assert.equal(await act("onFocus", true), true);
    assert.equal(await act("onBlur"), false);
    assert.equal(await act("onFocus", false), false, "a click is not keyboard focus");
    const [mark] = page.ui.all(({ props }) => props.className === "ic-picture-gif");
    assert.equal(mark.props["aria-hidden"], "true");
    page.ui.find("Open picture party.gif").props.onClick();
    assert.equal(page.opened[0][0].url, "blob:0", "the viewer gets the animation");
});

test("an animation above the limit stays a download and is not offered again", async () => {
    const file = { ...moving, data: gif(1024, 1024, times(257, gifFrame(0, 0, 1, 1))).toString("base64") };
    const page = chat({ load: async () => file });
    page.show([file]);
    await page.scroll(0);
    assert.match(page.ui.text(), /party\.gif is too large to play here/);
    assert.equal(page.ui.button("Try again"), undefined);
    assert.ok(page.ui.button(`Download party.gif (${file.size} bytes)`));
    assert.equal(page.urls.length, 0);
    await page.scroll(10);
    assert.equal(page.asked.length, 1, "it must not load again while it is near");
});

test("a first frame that is ready after the picture went away is not kept", async () => {
    const { promise, resolve } = Promise.withResolvers();
    const page = chat({ load: async () => moving, drawable: promise });
    page.show([moving]);
    await page.scroll(0);
    page.show(undefined);
    resolve(true);
    await page.ui.settle();
    assert.equal(page.urls.length, 0);
});

test("a picture that failed while it had keyboard focus does not play by itself after another try", async () => {
    const page = chat({ load: async () => moving, play: { useSetting: () => false } });
    page.show([moving]);
    await page.scroll(0);
    page.ui.find("Open picture party.gif").props.onFocus({ currentTarget: { matches: () => true } });
    await page.ui.settle();
    assert.deepEqual(page.shown(), ["blob:0"]);
    page.ui.all(({ type }) => type === "img")[0].props.onError();
    await page.ui.settle();
    page.ui.button("Try again").props.onClick();
    await page.scroll(0);
    assert.deepEqual(page.shown(), ["blob:3"], "the first frame of the second load");
});
