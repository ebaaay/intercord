import { Button } from "@components/Button";
import { useLayoutEffect, useRef, useState } from "@webpack/common";

import { decodeAttachment } from "./attachment";
import type { Attachment, AttachmentReference } from "./chat";
import { imagePreviewSize, isPreviewableImage } from "./imagePreview";

export type LoadAttachment = (id: string) => Promise<Attachment>;

type AttachmentProps = { file: AttachmentReference; load: LoadAttachment; };

async function loadMatchingAttachment({ file, load }: AttachmentProps) {
    const result = await load(file.id);
    if (result.id !== file.id || result.filename !== file.filename || result.size !== file.size ||
        result.contentType !== file.contentType || result.sha256 !== file.sha256) {
        throw new Error("Attachment changed");
    }
    return result;
}

function AttachmentDownload({ file, load }: AttachmentProps) {
    const active = useRef(false);
    const busy = useRef(false);
    const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");

    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);

    async function download() {
        if (!active.current || busy.current) return;
        busy.current = true;
        setStatus("loading");
        try {
            const result = await loadMatchingAttachment({ file, load });
            if (!active.current) return;
            const url = URL.createObjectURL(new Blob([decodeAttachment(result.data)], { type: "application/octet-stream" }));
            const link = document.createElement("a");
            link.href = url;
            link.download = result.filename.replace(/[\\/]/g, "_");
            try {
                link.click();
            } finally {
                // Allow the browser's download manager to take a reference first.
                setTimeout(() => URL.revokeObjectURL(url), 1_000);
            }
            setStatus("idle");
        } catch {
            if (active.current) setStatus("failed");
        } finally {
            busy.current = false;
        }
    }

    return <li>
        <Button size="small" variant="secondary" onClick={() => void download()} disabled={status === "loading"}>
            {status === "loading" ? "Downloading " : "Download "}<bdi>{file.filename}</bdi>
        </Button>
        {status === "failed" && <span role="alert">Couldn’t download this attachment.</span>}
    </li>;
}

function ImagePreview({ file, load }: AttachmentProps) {
    const request = useRef({ file, load });
    const currentUrl = useRef<string | undefined>(undefined);
    const [preview, setPreview] = useState<{ url: string; width: number; height: number; }>();
    const [failed, setFailed] = useState(false);

    function revoke() {
        if (currentUrl.current) URL.revokeObjectURL(currentUrl.current);
        currentUrl.current = undefined;
    }

    useLayoutEffect(() => {
        let active = true;
        void loadMatchingAttachment(request.current).then(result => {
            if (!active) return;
            const bytes = decodeAttachment(result.data);
            const size = imagePreviewSize(bytes, result.contentType);
            const url = URL.createObjectURL(new Blob([bytes], { type: result.contentType }));
            currentUrl.current = url;
            setPreview({ url, ...size });
        }).catch(() => {
            if (active) setFailed(true);
        });
        return () => {
            active = false;
            revoke();
        };
    }, []);

    if (failed) return <p role="status">Preview unavailable. You can still download the file.</p>;
    if (!preview) return <p role="status">Loading preview…</p>;
    return <img src={preview.url} width={preview.width} height={preview.height} alt={file.filename} onError={() => {
        revoke();
        setPreview(undefined);
        setFailed(true);
    }} />;
}

function ImageGallery({ images, load }: { images: AttachmentReference[]; load: LoadAttachment; }) {
    const [index, select] = useState(0);
    const file = images[index];
    return <figure className="ic-image-gallery">
        <div className="ic-image-gallery-preview">
            <ImagePreview key={JSON.stringify(file)} file={file} load={load} />
        </div>
        <figcaption>
            <bdi>{file.filename}</bdi>
            {images.length > 1 && <div className="ic-image-gallery-navigation">
                <Button size="small" variant="secondary" aria-label="Previous image" aria-disabled={index === 0}
                    onClick={() => select(at => Math.max(at - 1, 0))}>Previous</Button>
                <span aria-live="polite">{index + 1} of {images.length}</span>
                <Button size="small" variant="secondary" aria-label="Next image" aria-disabled={index === images.length - 1}
                    onClick={() => select(at => Math.min(at + 1, images.length - 1))}>Next</Button>
            </div>}
        </figcaption>
    </figure>;
}

export function MessageAttachments({ id, files, load, galleryOpen, toggleGallery }: {
    id?: string; files: AttachmentReference[]; load: LoadAttachment; galleryOpen: boolean; toggleGallery: () => void;
}) {
    const images = files.filter(file => isPreviewableImage(file.contentType));
    return <div className="ic-message-attachments">
        {images.length > 0 && <Button size="small" variant="secondary" aria-expanded={galleryOpen} onClick={toggleGallery}>
            {galleryOpen ? "Hide preview" : images.length === 1 ? "Preview image" : `Preview ${images.length} images`}
        </Button>}
        {galleryOpen && images.length > 0 && <ImageGallery key={images.map(image => image.id).join(":")} images={images} load={load} />}
        <ul id={id} className="ic-attachment-list" aria-label="Attachments">
            {files.map(file => <AttachmentDownload key={file.id} file={file} load={load} />)}
        </ul>
    </div>;
}
