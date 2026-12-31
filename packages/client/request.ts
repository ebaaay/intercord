// One anonymous read from a host, and the ways in which it can fail.

/** Every failure that a host can cause is one of the four classes below. */
export class HostError extends Error {
    override name = "HostError";
}

/** No answer: a network failure, the time limit, or a host that answers 5xx. */
export class UnreachableError extends HostError {
    override name = "UnreachableError";
}

/** The host answered and said no, for example because guests may not read a channel. */
export class RefusedError extends HostError {
    override name = "RefusedError";
    readonly status: number;

    constructor(status: number) {
        super(`The host refused the request with ${status}`);
        this.status = status;
    }
}

/** The host asks for a pause. The wait is missing if the host named none that makes sense. */
export class RateLimitedError extends HostError {
    override name = "RateLimitedError";
    readonly retryAfterMs: number | undefined;

    constructor(retryAfterMs: number | undefined) {
        super("The host asks to wait" + (retryAfterMs === undefined ? "" : ` ${retryAfterMs} ms`));
        this.retryAfterMs = retryAfterMs;
    }
}

/** The answer is a redirect, too large, no JSON, or not what the protocol allows. */
export class InvalidAnswerError extends HostError {
    override name = "InvalidAnswerError";
}

const MAX_ERROR_BYTES = 16 * 1024;
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;

/** Reads JSON. The time limit covers the whole answer, and the size limit the unpacked bytes. */
export async function readJson(url: string, maxBytes: number, timeoutMs: number): Promise<unknown> {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
        response = await fetch(url, {
            headers: { accept: "application/json" }, credentials: "omit", referrerPolicy: "no-referrer",
            cache: "no-store", redirect: "manual", signal
        });
    } catch (cause) {
        throw new UnreachableError("The host cannot be reached", { cause });
    }
    if (response.status === 200) return parseJson(await readBody(response, maxBytes));
    if (response.status === 429) throw new RateLimitedError(await readWait(response));
    // Nobody reads this body, so do not let it hold the connection.
    response.body?.cancel().catch(() => {});
    if (response.status >= 500) throw new UnreachableError(`The host is unavailable and answered ${response.status}`);
    if (response.status >= 400) throw new RefusedError(response.status);
    // A browser hides the status of a redirect and reports 0.
    throw new InvalidAnswerError(`Unexpected answer or redirect with status ${response.status}`);
}

async function readBody(response: Response, maxBytes: number) {
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
        let part;
        try {
            part = await reader.read();
        } catch (cause) {
            throw new UnreachableError("The host did not finish its answer", { cause });
        }
        if (part.done) break;
        size += part.value.length;
        if (size > maxBytes) {
            reader.cancel().catch(() => {});
            throw new InvalidAnswerError(`The answer exceeds ${maxBytes / 1024} KiB`);
        }
        chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

function parseJson(bytes: Uint8Array): unknown {
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (cause) {
        throw new InvalidAnswerError("The answer is not JSON", { cause });
    }
}

// v1 names milliseconds, the Discord-shaped API seconds. The header is rounded
// up, and a browser may not show it.
async function readWait(response: Response) {
    let body: { retryAfterMs?: unknown; retry_after?: unknown; } | null | undefined;
    try {
        body = parseJson(await readBody(response, MAX_ERROR_BYTES)) as { retryAfterMs?: unknown; retry_after?: unknown; } | null;
    } catch {
        // The status alone already says that the host wants a pause.
    }
    const header = response.headers.get("retry-after");
    return [
        body?.retryAfterMs,
        typeof body?.retry_after === "number" ? Math.ceil(body.retry_after * 1000) : undefined,
        header && /^\d{1,9}$/.test(header) ? Number(header) * 1000 : undefined
    ].find(wait => typeof wait === "number" && wait >= 0 && wait <= MAX_WAIT_MS) as number | undefined;
}
