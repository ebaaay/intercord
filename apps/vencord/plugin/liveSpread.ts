// Every open client hears of a change at the same moment, and a host cannot
// answer them all at once. Wait a random one to two seconds before asking. One
// question answers every notice that arrives meanwhile.
export function createSpread() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
        run(read: () => void) {
            timer ??= setTimeout(() => {
                timer = undefined;
                read();
            }, 1000 + Math.random() * 1000);
        },
        stop() {
            clearTimeout(timer);
            timer = undefined;
        }
    };
}
