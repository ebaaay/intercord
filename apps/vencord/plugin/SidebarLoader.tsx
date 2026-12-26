import { Button } from "@components/Button";
import { extractAndLoadChunks } from "@webpack";
import { useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { ReactNode } from "react";

import { channelViewBound } from "./ChannelView";
import { sidebarBound } from "./GuildSidebar";
import { menuLoader } from "./menuLoader";
import { serverViewLoaders } from "./sidebarPatch";

const { find, sidebar, channel } = serverViewLoaders;
const bound = () => sidebarBound() && channelViewBound();
const loadServerView = menuLoader(bound, () => Promise.all([
    extractAndLoadChunks(find, sidebar), extractAndLoadChunks(find, channel)
]));

// Discord gives up on a stalled script only after two minutes.
const SLOW_LOAD = 10_000;

// A community can be opened from Friends, or while Discord is still starting on
// a server page. Render it once both parts of the server view have loaded.
export function SidebarLoader({ page, children }: { page: HTMLElement; children: ReactNode; }) {
    const [state, setState] = useState<"loading" | "failed" | "ready">(() => bound() ? "ready" : "loading");
    const [slow, setSlow] = useState(false);
    const region = useRef<HTMLDivElement>(null);
    const keepFocus = useRef(false);
    useEffect(() => {
        if (state !== "loading") return;
        loadServerView().then(loaded => setState(loaded ? "ready" : "failed"));
        const timer = setTimeout(() => setSlow(true), SLOW_LOAD);
        return () => clearTimeout(timer);
    }, [state]);
    // Retry removes itself. Keep a keyboard user in the page through the load,
    // unless they move elsewhere meanwhile.
    useLayoutEffect(() => {
        if (!keepFocus.current) return;
        if (state === "loading") return region.current?.focus({ preventScroll: true });
        keepFocus.current = false;
        if (document.activeElement !== document.body) return;
        if (state === "failed") return region.current?.querySelector("button")?.focus();
        page.tabIndex = -1;
        page.addEventListener("blur", () => page.removeAttribute("tabindex"), { once: true });
        page.focus({ preventScroll: true });
    }, [state, page]);

    function retry() {
        keepFocus.current = !!region.current?.contains(document.activeElement);
        setSlow(false);
        setState("loading");
    }

    if (state === "ready") return <>{children}</>;
    // Separate keys give each state its own element, so its live region is announced.
    if (state === "loading") return <div key="loading" ref={region} className="ic-loading" role="status" tabIndex={-1}>
        Loading community…{slow && " This is taking longer than usual. You can keep waiting, or press Escape to go back."}
    </div>;
    return <div key="failed" ref={region} className="ic-status" role="alert">
        Discord’s server view didn’t load, so this community can’t open. Check your connection and retry. If it keeps failing, open any Discord server first.{" "}
        <Button size="small" onClick={retry}>Retry</Button>
    </div>;
}
