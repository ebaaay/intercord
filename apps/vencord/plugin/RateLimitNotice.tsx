import { useEffect, useState } from "@webpack/common";

import { formatWait, secondsLeft, untilNextSecond, type ActiveLimit } from "./rateLimit";

// Counts down on the second, and renders nothing in between.
export function useSecondsLeft(limit: ActiveLimit | undefined) {
    const [, tick] = useState(0);
    const seconds = secondsLeft(limit);
    useEffect(() => {
        if (!limit || !seconds) return;
        const timer = setTimeout(() => tick(count => count + 1), untilNextSecond(limit));
        return () => clearTimeout(timer);
    });
    return seconds;
}

// Screen readers hear why once and when it is over, not every second.
export function RateLimitNotice({ limit, seconds }: { limit?: ActiveLimit; seconds: number; }) {
    if (!limit) return null;
    return <div className="ic-status">
        <span role="status">{!seconds ? "You can send again." : limit.slowmode
            ? "Slowmode is on in this channel. Your message was kept."
            : "You’re sending messages too quickly. Your message was kept."}</span>
        {seconds > 0 && <> <span role="timer" aria-label="Time until you can send">{formatWait(seconds)}</span></>}
    </div>;
}
