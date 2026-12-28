export interface DirectoryTimer {
    start(): void;
    stop(): void;
}

export function createDirectoryTimer(read: () => void, delay = 60_000): DirectoryTimer {
    let timer: ReturnType<typeof setInterval> | undefined;
    return {
        start() {
            if (!timer) timer = setInterval(read, delay);
        },
        stop() {
            clearInterval(timer);
            timer = undefined;
        }
    };
}
