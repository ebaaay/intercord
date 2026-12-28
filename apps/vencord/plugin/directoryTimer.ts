export function createDirectoryTimer(read: () => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live: boolean | undefined;
    function schedule(healthy: boolean) {
        // Operator and other gateway writes can bypass this gateway's live feed.
        const delay = healthy ? 480_000 + Math.random() * 240_000 : 60_000;
        timer = setTimeout(() => {
            schedule(healthy);
            read();
        }, delay);
    }
    return {
        pace(healthy: boolean) {
            if (live === healthy) return;
            clearTimeout(timer);
            live = healthy;
            schedule(healthy);
        },
        stop() {
            clearTimeout(timer);
            live = undefined;
        }
    };
}
