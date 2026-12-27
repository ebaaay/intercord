import { LocaleStore, useEffect, useMemo } from "@webpack/common";

// The longest wait that a timer takes. A timeout can last 28 days.
const LONGEST = 2 ** 31 - 1;

// The host decides when a timeout is over, and the directory says so. Ask when
// it should be, and then again and again, because this clock may be ahead.
export function useTimeoutEnd(until: number | undefined, check: () => void) {
    useEffect(() => {
        if (until === undefined) return;
        let timer: ReturnType<typeof setTimeout>;
        const wait = () => {
            const left = until - Date.now();
            timer = setTimeout(() => {
                if (until <= Date.now()) check();
                wait();
            }, left > 0 ? Math.min(left + 100, LONGEST) : 5000);
        };
        wait();
        return () => clearTimeout(timer);
    }, [until]);
}

export function TimeoutNotice({ until }: { until: number; }) {
    const date = new Date(until);
    const dates = useMemo(() => new Intl.DateTimeFormat(LocaleStore.locale, { dateStyle: "medium", timeStyle: "short" }), []);
    return <span role="status">You are timed out until <time dateTime={date.toISOString()}>{dates.format(date)}</time>. You can still read here.</span>;
}
