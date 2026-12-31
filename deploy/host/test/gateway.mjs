// Speaks to the gateway of this host as the web server in front of it would.
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { json } from "node:stream/consumers";

export function readSettings(file) {
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const { INTERCORD_ORIGIN: origin, INTERCORD_ID_ISSUER: issuer, INTERCORD_COMMUNITY_ID: id } =
        Object.fromEntries(lines.map(line => line.split("=")));
    return { origin, issuer, id };
}

// With WEB=1 through the web server.
export const way = process.env.WEB ? { host: "127.0.0.1", port: 418 } : { socketPath: "/run/intercord-gateway/web.sock" };

export async function call(origin, method, path, body, credential) {
    const headers = { host: origin.slice(8), "x-forwarded-proto": "https" };
    if (credential) headers.authorization = "Bearer " + credential;
    const text = body && JSON.stringify(body);
    if (body) Object.assign(headers, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    const outgoing = request({ ...way, method, path, headers, agent: false, signal: AbortSignal.timeout(20_000) });
    outgoing.end(text);
    const [response] = await once(outgoing, "response");
    if (response.statusCode === 204) return { status: 204 };
    return { status: response.statusCode, body: await json(response) };
}
