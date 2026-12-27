// Discord focuses the last button of a dialog. The Enter that chose a menu entry
// may come twice, and the second must not already confirm. The time starts with
// the first frame, so a slow computer does not use it up before anything shows.
export function pressGuard() {
    let ready = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => { timer = setTimeout(() => { ready = true; }, 500); });
    return {
        ready: () => ready,
        stop() {
            cancelAnimationFrame(frame);
            clearTimeout(timer);
        }
    };
}
