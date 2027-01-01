import { useLayoutEffect, useRef, useState } from "@webpack/common";

import { decodeAttachment } from "./attachment";
import type { Attachment, AttachmentReference } from "./chat";
import { picturePreview } from "./imagePreview";

export type LoadAttachment = (id: string) => Promise<Attachment>;

export async function loadMatchingAttachment(file: AttachmentReference, load: LoadAttachment) {
    const result = await load(file.id);
    if (result.id !== file.id || result.filename !== file.filename || result.size !== file.size ||
        result.contentType !== file.contentType || result.sha256 !== file.sha256) {
        throw new Error("Attachment changed");
    }
    return result;
}

interface Job {
    run: () => Promise<void>;
    distance: () => number;
}

// Each picture is a whole file of up to 8 MiB. Only a few load at once, and the one
// nearest to the reader goes first. The pause lets a fast scroll pass without loading.
export function createPictureQueue(limit: number, pause: number) {
    const waiting = new Set<Job>();
    let running = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function next() {
        timer = undefined;
        while (running < limit && waiting.size) {
            const [{ job }] = Array.from(waiting, job => ({ job, distance: job.distance() })).sort((a, b) => a.distance - b.distance);
            waiting.delete(job);
            running++;
            void job.run().finally(() => {
                running--;
                next();
            });
        }
    }
    return (job: Job) => {
        waiting.add(job);
        timer ??= setTimeout(next, pause);
        return () => { waiting.delete(job); };
    };
}

const enqueue = createPictureQueue(2, 100);
// How far outside the visible part a picture starts to load, and where it is dropped again.
const LOAD_MARGIN = "600px 0px";
const KEEP_MARGIN = "2400px 0px";

type Size = { width: number; height: number; };
const sizes = new Map<string, Size>();

// The host doesn't say how large a picture is. A picture seen before in this session
// gets its exact place at once, any other one a box of fixed height.
export const knownSize = (file: AttachmentReference) => sizes.get(file.sha256);

// `still` is the first frame of an animation, as a picture of its own.
type Picture = { state: "waiting" | "failed" | "costly"; } | { state: "ready"; url: string; still?: string; size: Size; };

async function firstFrame(blob: Blob) {
    const frame = await createImageBitmap(blob);
    try {
        const canvas = new OffscreenCanvas(frame.width, frame.height);
        canvas.getContext("2d")!.drawImage(frame, 0, 0);
        return await canvas.convertToBlob();
    } finally {
        frame.close();
    }
}

export function usePicture(file: AttachmentReference, load: LoadAttachment, dropped: (url: string) => void) {
    const box = useRef<HTMLDivElement>(null);
    const latest = useRef({ load, dropped });
    latest.current = { load, dropped };
    const control = useRef<{ retry: () => void; broken: () => void; }>(undefined);
    const [picture, setPicture] = useState<Picture>({ state: "waiting" });

    useLayoutEffect(() => {
        const element = box.current;
        if (!element) return;
        let url: string | undefined;
        let still: string | undefined;
        let cancel: (() => void) | undefined;
        // The current load. An answer to an older one is thrown away.
        let current: object | undefined;

        function drop() {
            const used = url || current;
            current = undefined;
            cancel?.();
            cancel = undefined;
            if (url) {
                latest.current.dropped(url);
                URL.revokeObjectURL(url);
                if (still) URL.revokeObjectURL(still);
                url = still = undefined;
            }
            if (used) setPicture({ state: "waiting" });
        }
        function request() {
            if (cancel || current || url) return;
            const token = {};
            cancel = enqueue({
                distance() {
                    const { top, bottom } = element!.getBoundingClientRect();
                    return Math.abs((top + bottom - window.innerHeight) / 2);
                },
                async run() {
                    cancel = undefined;
                    current = token;
                    try {
                        const result = await loadMatchingAttachment(file, latest.current.load);
                        if (current !== token) return;
                        const bytes = decodeAttachment(result.data);
                        const preview = picturePreview(bytes, result.contentType);
                        if (!preview) return setPicture({ state: "costly" });
                        const size = { width: preview.width, height: preview.height };
                        const blob = new Blob([bytes], { type: result.contentType });
                        // An image element stays blank without an error when only the first bytes are good.
                        const frame = preview.animated ? await firstFrame(blob) : undefined;
                        if (!frame) (await createImageBitmap(blob, { resizeWidth: 8, resizeHeight: 8 })).close();
                        if (current !== token) return;
                        url = URL.createObjectURL(blob);
                        still = frame && URL.createObjectURL(frame);
                        if (sizes.size > 500) sizes.clear();
                        sizes.set(file.sha256, size);
                        setPicture({ state: "ready", url, still, size });
                    } catch {
                        if (current === token) setPicture({ state: "failed" });
                    }
                }
            });
        }
        control.current = {
            retry() {
                drop();
                request();
            },
            // The bytes looked right, but the browser couldn't draw them.
            broken() {
                drop();
                current = {};
                setPicture({ state: "failed" });
            }
        };

        const root = element.closest(".ic-history")?.firstElementChild;
        const near = new IntersectionObserver(entries => {
            if (entries.at(-1)?.isIntersecting) return request();
            // Not started yet, and the reader has moved on.
            cancel?.();
            cancel = undefined;
        }, { root, rootMargin: LOAD_MARGIN });
        const keep = new IntersectionObserver(entries => {
            if (!entries.at(-1)?.isIntersecting && (url || current)) drop();
        }, { root, rootMargin: KEEP_MARGIN });
        near.observe(element);
        keep.observe(element);
        return () => {
            near.disconnect();
            keep.disconnect();
            drop();
        };
    }, []);

    return {
        box, picture,
        retry: () => control.current?.retry(),
        broken: () => control.current?.broken()
    };
}
