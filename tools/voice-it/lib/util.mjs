export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function until(what, ms, condition, every = 50) {
    const start = Date.now();
    let last;
    do {
        last = await condition();
        if (last === true) return Date.now() - start;
        await sleep(every);
    } while (Date.now() - start < ms);
    throw new Error(`${what} did not happen within ${ms} ms${last ? ` (last: ${last})` : ""}`);
}

export function deadline(what, ms, promise) {
    let timer;
    const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms); });
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}
