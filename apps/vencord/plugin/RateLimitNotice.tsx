import { useEffect, useState } from "@webpack/common";

import { formatWait, secondsLeft, untilNextSecond, type ActiveLimit, type LimitRules } from "./rateLimit";

// Counts down on the second, and renders nothing in between. A wait from other
// rules than the current ones is over.
export function useSecondsLeft(limit: ActiveLimit | undefined, rules: LimitRules) {
    const [, tick] = useState(0);
    const seconds = secondsLeft(limit, undefined, rules);
    useEffect(() => {
        if (!limit || !seconds) return;
        const timer = setTimeout(() => tick(count => count + 1), untilNextSecond(limit));
        return () => clearTimeout(timer);
    });
    return seconds;
}

// Screen readers hear why once and when it is over, not every second. The status
// element is always there, because some skip text that appears together with it.
export function RateLimitNotice({ limit, seconds }: { limit?: ActiveLimit; seconds: number; }) {
    return <div className={limit && "ic-status"}>
        <span role="status">{!limit ? "" : !seconds ? "You can send again." : limit.slowmode
            ? "Slowmode is on in this channel. Your message was kept."
            : limit.uploading ? "Too many files are being uploaded here right now. Your message was kept."
            : "You’re sending messages too quickly. Your message was kept."}</span>
        {limit && seconds > 0 && <> <span role="timer" aria-label="Time until you can send">{formatWait(seconds)}</span></>}
    </div>;
}
