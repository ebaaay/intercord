import { Button } from "@components/Button";
import { useLayoutEffect, useRef, useState } from "@webpack/common";

import { decodeAttachment } from "./attachment";
import type { Attachment, AttachmentReference } from "./chat";

export type LoadAttachment = (id: string) => Promise<Attachment>;

export function AttachmentDownload({ file, load }: { file: AttachmentReference; load: LoadAttachment; }) {
    const active = useRef(false);
    const busy = useRef(false);
    const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");

    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);

    async function download() {
        if (busy.current) return;
        busy.current = true;
        setStatus("loading");
        try {
            const result = await load(file.id);
            if (!active.current) return;
            if (result.filename !== file.filename || result.size !== file.size ||
                result.contentType !== file.contentType || result.sha256 !== file.sha256) {
                throw new Error("Attachment changed");
            }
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
