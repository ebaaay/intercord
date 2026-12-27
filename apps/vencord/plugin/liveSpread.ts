// Every open client hears of a change at the same moment, and a host answers one
// question after another. Wait a random time before asking, longer in a larger
// community. One question answers every notice that arrives meanwhile.
const FIRST = 1000;
const PER_MEMBER = 25;
const LONGEST = 30_000;

export function createSpread() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return {
        run(read: () => void, members = 0) {
            timer ??= setTimeout(() => {
                timer = undefined;
                read();
            }, FIRST + Math.random() * Math.min(Math.max(members * PER_MEMBER, 1000), LONGEST));
        },
        stop() {
            clearTimeout(timer);
            timer = undefined;
        }
    };
}

// Asks again after a failed read: three times, each after a longer random wait.
// Then the regular read of every minute has to do.
export function createRetry() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failed = 0;
    return {
        again(read: () => void) {
            clearTimeout(timer);
            if (failed === 3) return;
            timer = setTimeout(read, 3000 * 2 ** failed * (1 + Math.random()));
            failed++;
        },
        done() {
            clearTimeout(timer);
            failed = 0;
        }
    };
}
