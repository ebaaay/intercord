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
