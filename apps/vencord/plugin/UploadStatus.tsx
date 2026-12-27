import { Button } from "@components/Button";
import { useEffect, useState } from "@webpack/common";

import { attachmentApi } from "./api";
import { stopUploads, type DraftAttachment } from "./draft";
import type { UploadProgress } from "./uploads";

// Shown while a message with files is being sent. `done` has the files that the
// host has confirmed. `say` tells a screen reader each step.
export function UploadStatus({ files, done, visit, say }: {
    files: DraftAttachment[]; done?: WeakMap<DraftAttachment, string>; visit: string; say: (text: string) => void;
}) {
    const [progress, setProgress] = useState<UploadProgress | null>(null);
    useEffect(() => {
        let open = true;
        const timer = setInterval(async () => {
            const next = await attachmentApi?.attachmentProgress(visit, files.map(file => file.nonce)).catch(() => null);
            // Always a new value, because `done` changes without a render of its own.
            if (open) setProgress(next ? { ...next } : { nonce: "", sent: 0, total: 0 });
        }, 500);
        return () => {
            open = false;
            clearInterval(timer);
        };
    }, [files, visit]);
    const at = files.findIndex(file => !done?.has(file));
    const place = files.length > 1 ? ` (${at + 1} of ${files.length})` : "";
    useEffect(() => {
        say(at < 0 ? "Sending…" : "Uploading " + files[at].file.name + place);
    }, [at, files]);
    // Nothing can be taken back once the message itself is on its way.
    if (at < 0) return <div className="ic-upload">Sending…</div>;
    const { file, nonce } = files[at];
    const percent = progress?.nonce === nonce && progress.total ? Math.floor(progress.sent / progress.total * 100) : 0;
    return <div className="ic-upload">
        {/* First, because the member list covers the right side of a narrow window. */}
        <Button size="small" variant="secondary" onClick={() => {
            stopUploads(files);
            void attachmentApi?.stopAttachmentUploads(visit, files.map(entry => entry.nonce)).catch(() => {});
        }}>Stop upload</Button>
        <span>Uploading <bdi>{file.name}</bdi>{place}</span>
        <progress max={100} value={percent} aria-label={"Upload of " + file.name} />
        <span>{percent}%</span>
    </div>;
}
