import type { Call, Timer } from "./voiceEngineTypes";

export function createVoiceTimers(current: () => Call | undefined) {
    const timers = new Map<Timer, ReturnType<typeof setTimeout>>();

    function clear(...names: Timer[]) {
        for (const name of names) {
            clearTimeout(timers.get(name));
            timers.delete(name);
        }
    }

    function after(owner: Call | undefined, name: Timer, ms: number, run: () => void) {
        if (current() !== owner) return;
        clear(name);
        const timer = setTimeout(() => {
            if (current() !== owner || timers.get(name) !== timer) return;
            timers.delete(name);
            run();
        }, ms);
        timers.set(name, timer);
    }

    return { after, clear, has: (name: Timer) => timers.has(name), reset: () => clear(...timers.keys()) };
}
