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

// The one JSON value that a child process prints. Whatever goes wrong rejects.
export function readJson(child, name) {
    let output = "";
    let errors = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { errors += chunk; });
    return new Promise((resolve, reject) => {
        child.on("error", reject);
        // Not "exit": the output can still be on its way then.
        child.on("close", code => {
            try {
                if (code !== 0) throw new Error(errors.trim().split("\n").find(line => line.includes("Error")) ?? `exit code ${code}`);
                resolve(JSON.parse(output));
            } catch (error) { reject(new Error(`${name} failed: ${error.message}`)); }
        });
    });
}

// What does not fit the name on its slot. `played` holds { at, slot, hz, holder } in order, `tones` the tone of each
// member, and `voices` the tones of those who speak at all. Where a tone begins, a reading or two can show another
// frequency. If that is nobody's voice and the right tone follows within 200 ms, it is one of the `starts`. `wrong` is the first other one.
export function strangeReadings(played, tones, voices) {
    const near = (one, two) => Math.abs(one - two) <= 15;
    const fits = ({ holder, hz }) => tones.has(holder) && near(tones.get(holder), hz);
    const strange = played.filter(reading => !fits(reading));
    const starts = strange.filter(reading => {
        const after = played.filter(({ slot, at }) => slot === reading.slot && at >= reading.at);
        const right = after.findIndex(fits);
        return reading.holder && right > 0 && after[right].at - reading.at <= 200 &&
            after.slice(0, right).every(({ holder, hz }) => holder === reading.holder && !voices.some(voice => near(voice, hz))) && after[right].holder === reading.holder;
    });
    return { starts, wrong: strange.find(reading => !starts.includes(reading)) };
}
