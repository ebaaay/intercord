import assert from "node:assert/strict";
import test from "node:test";

import { imagePreviewSize, isPreviewableImage } from "../plugin/imagePreview.ts";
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

function image(name, bytes = png(24, 18)) {
    return { id: name, filename: name + ".png", contentType: "image/png", size: bytes.length, sha256: "sha-" + name, data: bytes.toString("base64") };
}

// A chat with an element for every picture. scroll() says how far each one is from the reader.
function chat({ setting = { useSetting: () => true }, load, drawable = true } = {}) {
    const urls = [], revoked = [], opened = [], closed = [], downloads = [], asked = [], timers = [], observers = new Set(), keys = new Set(), elements = new Map();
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
            createImageBitmap: async () => drawable ? { close() {} } : Promise.reject(new Error("InvalidStateError")), setTimeout: run => timers.push(run),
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
        getUserSettingLazy: () => setting, openImageModal: (...args) => opened.push(args), closeModal: key => closed.push(key),
        returnToRow: () => focused++
    });
    const answer = id => {
        asked.push(id);
        return load(id);
    };
    return {
        ui, keys, urls, revoked, opened, closed, downloads, asked, focused: () => focused, limited: () => limited,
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
