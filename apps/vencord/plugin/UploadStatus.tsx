import { Button } from "@components/Button";
import { useEffect, useState } from "@webpack/common";

import { attachmentApi } from "./api";
import { stopUploads, type DraftAttachment } from "./draft";
import type { UploadProgress } from "./uploads";

// Shown while a message with files is being sent. `done` has the files that the
// host has confirmed.
export function UploadStatus({ files, done, visit }: {
    files: DraftAttachment[]; done?: WeakMap<DraftAttachment, string>; visit: string;
}) {
    const [progress, setProgress] = useState<UploadProgress | null>(null);
    useEffect(() => {
        let open = true;
        const timer = setInterval(async () => {
            const next = await attachmentApi?.attachmentProgress(visit, files.map(file => file.nonce)).catch(() => null);
            if (open) setProgress(next ?? null);
        }, 500);
        return () => {
            open = false;
            clearInterval(timer);
        };
    }, [files, visit]);
    const at = files.findIndex(file => !done?.has(file));
    // Nothing can be taken back once the message itself is on its way.
    if (at < 0) return <div className="ic-upload">Sending…</div>;
    const { file, nonce } = files[at];
    const percent = progress?.nonce === nonce && progress.total ? Math.floor(progress.sent / progress.total * 100) : 0;
    return <div className="ic-upload">
        <span>Uploading <bdi>{file.name}</bdi>{files.length > 1 && ` (${at + 1} of ${files.length})`}</span>
        <progress max={100} value={percent} aria-label={"Upload of " + file.name} />
        <span>{percent}%</span>
        <Button size="small" variant="secondary" onClick={() => {
            stopUploads(files);
            void attachmentApi?.stopAttachmentUploads(visit, files.map(entry => entry.nonce)).catch(() => {});
        }}>Stop upload</Button>
    </div>;
}
