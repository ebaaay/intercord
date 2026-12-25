import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import { imagePreviewSize, isPreviewableImage } from "../plugin/imagePreview.ts";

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

const source = readFileSync(new URL("../plugin/MessageAttachments.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source + "\nexport { AttachmentDownload, ImageGallery, ImagePreview };", {
    fileName: "MessageAttachments.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React }
});

function fixture() {
    const exports = {};
    const urls = [], revoked = [], downloads = [], timers = [];
    let current;
    const host = {
        Button: "button",
        decodeAttachment: data => Buffer.from(data, "base64"),
        imagePreviewSize, isPreviewableImage,
        useRef(value) {
            const key = current.cursor++;
            return current.values[key] ??= { current: value };
        },
        useState(initial) {
            const state = current;
            const key = state.cursor++;
            if (!(key in state.values)) state.values[key] = initial;
            return [state.values[key], value => {
                state.values[key] = typeof value === "function" ? value(state.values[key]) : value;
            }];
        },
        useLayoutEffect(apply) {
            if (!current.mounted) current.cleanups.push(apply());
        }
    };
    runInNewContext(outputText, {
        exports, require: () => host, Blob,
        React: { createElement: (type, props, ...children) => ({ ...props, type, children }) },
        URL: {
            createObjectURL(blob) {
                const url = "blob:mock/" + urls.length;
                urls.push({ url, blob });
                return url;
            },
            revokeObjectURL(url) { revoked.push(url); }
        },
        document: { createElement: () => ({ click() { downloads.push({ href: this.href, filename: this.download }); } }) },
        setTimeout: callback => timers.push(callback)
    });
    function mount(component, props) {
        const state = { cursor: 0, cleanups: [], values: [] };
        function render() {
            current = state;
            state.cursor = 0;
            const tree = exports[component](props);
            state.mounted = true;
            return tree;
        }
        render();
        return { render, close: () => state.cleanups.splice(0).forEach(cleanup => cleanup()) };
    }
    return { ...exports, mount, urls, revoked, downloads, timers };
}

function image(name) {
    const bytes = png(24, 18);
    return {
        id: name, filename: name + ".png", contentType: "image/png", size: bytes.length, sha256: "verified",
        data: bytes.toString("base64")
    };
}

test("the gallery is closed on initial render and treats SVG as a download", () => {
    const ui = fixture();
    const load = assert.fail;
    const files = [image("capture"), { ...image("diagram"), contentType: "image/svg+xml" }];
    const closed = ui.MessageAttachments({ files, load, galleryOpen: false });
    assert.equal(closed.children[0].children[0], "Preview image");
    assert.equal(closed.children[1], false);
    assert.equal(closed.children[2].children[0].length, 2);
    assert.equal(ui.urls.length, 0);
});

test("gallery navigation selects one image at a time and stops at the first and last image", () => {
    const ui = fixture();
    const images = [image("first"), image("second")];
    const gallery = ui.mount("ImageGallery", { images, load: assert.fail });
    const selected = () => gallery.render().children[0].children[0].file.id;
    const controls = () => gallery.render().children[1].children[1].children;
    assert.equal(selected(), "first");
    assert.equal(controls()[0]["aria-disabled"], true);
    controls()[0].onClick();
    assert.equal(selected(), "first");
    controls()[2].onClick();
    assert.equal(selected(), "second");
    assert.equal(controls()[2]["aria-disabled"], true);
    controls()[2].onClick();
    assert.equal(selected(), "second");
    controls()[0].onClick();
    assert.equal(selected(), "first");
    assert.equal(ui.urls.length, 0);
});

test("switching images discards late results and closing releases the rendered URL", async () => {
    const ui = fixture();
    const pending = Promise.withResolvers();
    const first = image("first");
    const second = image("second");
    const selected = ui.mount("ImagePreview", { file: first, load: () => pending.promise });
    selected.close();
    const next = ui.mount("ImagePreview", { file: second, load: () => Promise.resolve(second) });
    await setImmediate();
    assert.equal(ui.urls.length, 1);
    assert.equal(next.render().alt, second.filename);
    assert.equal(next.render().src, ui.urls[0].url);
    next.close();
    const returned = ui.mount("ImagePreview", { file: first, load: () => Promise.resolve(first) });
    pending.resolve(first);
    await setImmediate();
    assert.equal(ui.urls.length, 2);
    assert.equal(returned.render().alt, first.filename);
    returned.close();
    assert.deepEqual(ui.revoked, ui.urls.map(item => item.url));
});

test("preview denial and mismatched metadata create no URL, while ordinary downloads stay binary", async () => {
    const ui = fixture();
    const file = image("photo");
    for (const load of [() => Promise.reject(new Error("Access revoked")), () => Promise.resolve({ ...file, sha256: "other" })]) {
        const preview = ui.mount("ImagePreview", { file, load });
        await setImmediate();
        assert.equal(preview.render().role, "status");
        assert.match(preview.render().children[0], /Preview unavailable/);
        preview.close();
    }
    assert.equal(ui.urls.length, 0);
    const download = ui.mount("AttachmentDownload", { file, load: () => Promise.resolve(file) });
    download.render().children[0].onClick();
    await setImmediate();
    assert.equal(ui.urls[0].blob.type, "application/octet-stream");
    assert.deepEqual(ui.downloads, [{ href: ui.urls[0].url, filename: file.filename }]);
    ui.timers[0]();
    assert.deepEqual(ui.revoked, [ui.urls[0].url]);
    download.close();
});
