// A page and a write acknowledgement may arrive in either order. A successful
// page is authoritative, even when its contents are identical to the last one.
export function createHistorySync() {
    let revision = 0;

    function invalidate() {
        revision++;
    }

    function beginRead() {
        const started = revision;
        return () => {
            if (started !== revision) return false;
            invalidate();
            return true;
        };
    }

    // A replay may confirm a row outside the current page without a live event.
    // A late acknowledgement may precede a newer edit or deletion on the server.
    async function write<T>(request: () => Promise<T>, apply: (row: T) => void, refresh: () => void, replay = false) {
        const started = revision;
        const row = await request();
        const stale = started !== revision;
        invalidate();
        if (stale || replay) refresh();
        else apply(row);
    }

    return { beginRead, write, invalidate };
}
