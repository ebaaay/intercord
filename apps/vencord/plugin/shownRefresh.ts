// How long a view that is shown again may stay unchecked.
export const SHOWN_WAIT = 5000;

// Checks a view when the client is shown again. Windows can be hidden and shown many times a
// second, so further checks wait until SHOWN_WAIT after the last one. The last show is never
// dropped. `missed` says that something is known to have changed, which needs no wait: each
// check answers the notice, so these stay as rare as the changes.
export function refreshWhenShown(refresh: () => void, missed = () => false) {
    let last = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function run() {
        clearTimeout(timer);
        timer = undefined;
        // The next show finds the wait over and checks at once.
        if (document.hidden) return;
        last = performance.now();
        refresh();
    }
    function changed() {
        if (document.hidden) return;
        const wait = last + SHOWN_WAIT - performance.now();
        if (wait <= 0 || missed()) run();
        else timer ??= setTimeout(run, wait);
    }
    document.addEventListener("visibilitychange", changed);
    return () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", changed);
    };
}
