import { Button } from "@components/Button";
import { extractAndLoadChunks } from "@webpack";
import { useEffect, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { sidebarBound } from "./GuildSidebar";
import { menuLoader } from "./menuLoader";
import { sidebarLoader } from "./sidebarPatch";

const loadSidebar = menuLoader(sidebarBound, () => extractAndLoadChunks([sidebarLoader.find], sidebarLoader.match));

// Discord loads its server view on the first visit to a server. Opening a
// community from Friends can come first, so load it before rendering one.
export function SidebarLoader({ children }: { children: ReactNode; }) {
    const [state, setState] = useState<"loading" | "failed" | "ready">(() => sidebarBound() ? "ready" : "loading");
    useEffect(() => {
        if (state !== "loading") return;
        let open = true;
        loadSidebar().then(bound => { if (open) setState(bound ? "ready" : "failed"); });
        return () => { open = false; };
    }, [state]);

    if (state === "ready") return <>{children}</>;
    if (state === "loading") return <div className="ic-loading" role="status">Loading community…</div>;
    return <div className="ic-status" role="alert">
        Discord’s server view didn’t load, so this community can’t open. Check your connection and retry. If it keeps failing, open any Discord server first.{" "}
        <Button size="small" onClick={() => setState("loading")}>Retry</Button>
    </div>;
}
