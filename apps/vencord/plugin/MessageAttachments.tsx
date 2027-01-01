import { getUserSettingLazy } from "@api/UserSettings";
import { Button } from "@components/Button";
import { openImageModal } from "@utils/discord";
import { AccessibilityStore, closeModal, useLayoutEffect, useRef, useState, useStateFromStores, WindowStore } from "@webpack/common";

import { decodeAttachment } from "./attachment";
import type { AttachmentReference } from "./chat";
import { isPreviewableImage } from "./imagePreview";
import { returnToRow } from "./rowFocus";
import { knownSize, loadMatchingAttachment, type LoadAttachment, usePicture } from "./picture";

type AttachmentProps = { file: AttachmentReference; load: LoadAttachment; };

// "Display images, videos and embeds: when uploaded directly to Discord". This Discord
// build either has the setting or not, so the hook order never changes.
const showPictures = getUserSettingLazy<boolean>("textAndImages", "inlineAttachmentMedia")!;
function usePicturesShown() {
    try {
        return showPictures.useSetting() !== false;
    } catch {
        return true;
    }
}

// "Automatically play GIFs when Discord is focused". Less motion counts as off, and so does
// a Discord without the setting, because the picture still plays on request.
const playPictures = getUserSettingLazy<boolean>("textAndImages", "gifAutoPlay")!;
function usePicturesPlay() {
    const calm = useStateFromStores([AccessibilityStore, WindowStore], () => AccessibilityStore.useReducedMotion || !WindowStore.isFocused());
    try {
        return playPictures.useSetting() === true && !calm;
    } catch {
        return false;
    }
}

export function fileSize(bytes: number) {
    if (bytes < 1024) return bytes + " bytes";
    const [value, unit] = bytes < 1024 * 1024 ? [bytes / 1024, "KB"] : [bytes / 1024 / 1024, "MB"];
    return Number(value.toFixed(2)) + " " + unit;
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
            const result = await loadMatchingAttachment(file, load);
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

    return <div className="ic-attachment">
        <Button size="small" variant="secondary" onClick={() => void download()} disabled={status === "loading"}>
            <span>{status === "loading" ? "Downloading" : "Download"} <bdi>{file.filename}</bdi> ({fileSize(file.size)})</span>
        </Button>
        {status === "failed" && <span role="alert">Couldn’t download this attachment.</span>}
    </div>;
}

// Discord's own viewer, which has room for one of these at a time.
const VIEWER = "Media Viewer Modal";
let viewed: string | undefined;

function Picture({ file, load, alone, limitTabs }: AttachmentProps & { alone: boolean; limitTabs?: () => void; }) {
    // Set while the viewer shows this picture.
    const forget = useRef<(() => void) | undefined>(undefined);
    const { box, picture, retry, broken } = usePicture(file, load, url => {
        forget.current?.();
        if (viewed === url) closeModal(VIEWER);
    });
    // Only before the first load, so that the box never changes its size on screen.
    const [size] = useState(() => alone ? knownSize(file) : undefined);
    const button = useRef<HTMLButtonElement>(null);
    const plays = usePicturesPlay();
    const [pointed, setPointed] = useState(false);
    const [focused, setFocused] = useState(false);
    const still = picture.state === "ready" && !plays && !pointed && !focused ? picture.still : undefined;
    useLayoutEffect(() => {
        limitTabs?.();
        // The button is gone, and React reports no blur for that.
        if (!button.current) setFocused(false);
    }, [picture.state]);

    function open() {
        if (picture.state !== "ready") return;
        viewed = picture.url;
        function closed() {
            forget.current?.();
            returnToRow(button.current);
        }
        // The viewer doesn't call onClose for this key.
        function escape(event: KeyboardEvent) {
            if (event.key === "Escape") closed();
        }
        forget.current?.();
        document.addEventListener("keydown", escape, true);
        forget.current = () => {
            document.removeEventListener("keydown", escape, true);
            forget.current = undefined;
        };
        // The address stays inside this window. With a width and no height the viewer uses it as it
        // is, and without media options it has no button or menu that would report it.
        openImageModal({ url: picture.url, width: picture.size.width, alt: file.filename }, {
            shouldHideMediaOptions: true,
            onClose: closed
        } as Parameters<typeof openImageModal>[1]);
    }

    return <div className="ic-picture" ref={box} data-state={picture.state} style={size && {
        inlineSize: Math.min(size.width, 550, size.width * 350 / size.height), blockSize: "auto", aspectRatio: size.width + "/" + size.height
    }} onMouseEnter={() => setPointed(true)} onMouseLeave={() => setPointed(false)}>
        {picture.state === "failed" ? <div className="ic-picture-failed">
            <span role="status">Couldn’t show <bdi>{file.filename}</bdi>.</span>
            <Button size="small" variant="secondary" onClick={retry}>Try again</Button>
        </div> : picture.state === "costly" ? <div className="ic-picture-failed">
            <span role="status"><bdi>{file.filename}</bdi> is too large to play here.</span>
        </div> : <button type="button" ref={button} className="ic-picture-open" aria-label={"Open picture " + file.filename}
            aria-disabled={picture.state !== "ready"} onClick={open}
            onFocus={event => setFocused(event.currentTarget.matches(":focus-visible"))} onBlur={() => setFocused(false)}>
            {picture.state === "ready" && <img src={still ?? picture.url} alt="" decoding="async" draggable={false} onError={broken} />}
            {still && <span className="ic-picture-gif" aria-hidden="true">GIF</span>}
        </button>}
        <AttachmentDownload file={file} load={load} />
    </div>;
}

export function MessageAttachments({ id, files, load, limitTabs }: {
    id?: string; files: AttachmentReference[]; load: LoadAttachment; limitTabs?: () => void;
}) {
    const shown = usePicturesShown();
    const pictures = shown ? files.filter(file => isPreviewableImage(file.contentType)) : [];
    const others = files.filter(file => !pictures.includes(file));
    return <div id={id} className="ic-message-attachments" role="group" aria-label="Attachments">
        {pictures.length > 0 && <div className="ic-pictures" data-count={pictures.length}>
            {pictures.map(file => <Picture key={file.id + file.sha256} file={file} load={load} alone={pictures.length === 1} limitTabs={limitTabs} />)}
        </div>}
        {others.map(file => <AttachmentDownload key={file.id} file={file} load={load} />)}
    </div>;
}
