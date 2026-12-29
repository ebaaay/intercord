export function createDirectoryTimer(read: () => void) {
    let cancel: (() => void) | undefined;
    let live: boolean | undefined;
    function schedule(also?: () => void) {
        // Operator and other gateway writes can bypass this gateway's live feed.
        const timer = setTimeout(() => {
            schedule(also);
            read();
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
                const timer = setInterval(read, 60_000);
                cancel = () => clearInterval(timer);
            }
        },
        stop() {
            cancel?.();
            cancel = undefined;
            live = undefined;
        }
    };
}
