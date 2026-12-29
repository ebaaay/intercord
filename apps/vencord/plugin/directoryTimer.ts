export function createDirectoryTimer(read: () => void, pacedNotices = false) {
    let cancel: (() => void) | undefined;
    let live: boolean | undefined;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let listPending = false;
    let lastNoticeRead = -Infinity;

    function cancelNotice() {
        clearTimeout(pending);
        pending = undefined;
        listPending = false;
    }

    function schedule(also?: () => void) {
        // Operator and other gateway writes can bypass this gateway's live feed.
        const timer = setTimeout(() => {
            schedule(also);
            if (!pacedNotices || (pending === undefined && performance.now() - lastNoticeRead >= 60_000)) {
                if (pacedNotices) lastNoticeRead = performance.now();
                read();
            }
            also?.();
        }, 480_000 + Math.random() * 240_000);
        cancel = () => clearTimeout(timer);
    }
    return {
        pace(healthy: boolean, also?: () => void) {
            if (live === healthy) return;
            cancel?.();
            live = healthy;
            if (healthy) schedule(also);
            else {
                cancelNotice();
                const timer = setInterval(read, 60_000);
                cancel = () => clearInterval(timer);
            }
        },
        notice(kind: "activity" | "catalog") {
            if (!live || listPending || (pending !== undefined && kind === "activity")) return;
            cancelNotice();
            // Visibility and metadata changes can supersede a pending unread refresh.
            listPending = kind === "catalog";
            const wait = listPending ? 0 : Math.max(0, lastNoticeRead + 60_000 - performance.now());
            pending = setTimeout(() => {
                cancelNotice();
                lastNoticeRead = performance.now();
                read();
            }, wait + 1000 + Math.random() * 2000);
        },
        stop() {
            cancelNotice();
            cancel?.();
            cancel = undefined;
            live = undefined;
        }
    };
}
