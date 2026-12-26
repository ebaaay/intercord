// The host's TLS proxy in the desktop tests. It records what clients send.
import { request } from "node:http";
import { connect } from "node:net";

const loopback = "127.0.0.1";

export const encode = (text, encoding) => Buffer.from(text).toString(encoding);

// Proofs and offers carry base64url JSON, so search two decoded layers too,
// and look for each secret as plain text and as hex.
export function leaks(messages, secrets) {
    let all = messages.join("\n"), layer = all;
    for (let depth = 0; depth < 2; depth++) {
        layer = (layer.match(/[\w-]{16,}/g) ?? []).map(part => Buffer.from(part, "base64url").toString("latin1")).join("\n");
        all += "\n" + layer;
    }
    const lower = all.toLowerCase();
    return [...secrets].some(secret => all.includes(secret) || lower.includes(encode(secret, "hex")));
}

export function createHostProxy(host) {
    // Everything the clients send to the host, before the proxy drops a header.
    // Phoenix has no other network input here, and its worker only hears from
    // Phoenix, so a secret missing from this list reached neither of them.
    const received = [];
    const credentials = new Set();
    // `ended` is the last bearer that signed out. Set `backend` to a port.
    // `block` cuts one bearer's client off until `unblock`.
    const traffic = { received, credentials, ended: undefined, backend: undefined, handler, upgrade, block, unblock };
    const blocked = new Set(), sockets = new Map();

    function block(authorization) {
        blocked.add(authorization);
        for (const [socket, owner] of sockets) if (owner === authorization) socket.destroy();
    }

    function unblock(authorization) {
        blocked.delete(authorization);
    }

    function record(incoming) {
        received.push(incoming.url, ...incoming.rawHeaders);
        const chunks = [], body = received.push("") - 1;
        // Phoenix gets each chunk at once, so keep a body that never finishes too.
        incoming.on("data", chunk => {
            chunks.push(chunk);
            received[body] = Buffer.concat(chunks).toString();
        });
        const { authorization } = incoming.headers;
        if (authorization) credentials.add(authorization);
        if (incoming.method === "DELETE" && incoming.url.endsWith("/membership/session")) traffic.ended = authorization;
    }

    // Phoenix's member plug requires its TLS proxy to set both headers. Never
    // forward a client-supplied authority, destination, or forwarding chain.
    function handler(incoming, outgoing) {
        const port = traffic.backend;
        if (!port || incoming.headers.host !== host || !incoming.url.startsWith("/")) {
            outgoing.destroy();
            return;
        }
        record(incoming);
        if (blocked.has(incoming.headers.authorization)) return outgoing.destroy();
        const headers = { host, "x-forwarded-proto": "https" };
        for (const name of ["authorization", "content-type", "content-length"]) {
            if (incoming.headers[name]) headers[name] = incoming.headers[name];
        }
        const upstream = request({
            host: loopback, port, agent: false, headers,
            method: incoming.method, path: incoming.url, signal: AbortSignal.timeout(8000)
        }, response => {
            response.on("error", () => outgoing.destroy());
            outgoing.writeHead(response.statusCode, response.headers);
            response.pipe(outgoing);
        });
        upstream.on("error", () => outgoing.destroy());
        outgoing.on("close", () => upstream.destroy());
        incoming.on("error", () => upstream.destroy());
        incoming.pipe(upstream);
    }

    // The live socket: one TCP stream to Phoenix with the same two headers.
    function upgrade(incoming, socket, head) {
        const port = traffic.backend, { authorization } = incoming.headers;
        socket.on("error", () => socket.destroy());
        if (!port || incoming.headers.host !== host || !incoming.url.startsWith("/")) return socket.destroy();
        record(incoming);
        if (blocked.has(authorization)) return socket.destroy();
        const names = ["authorization", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version"];
        const lines = names.filter(name => incoming.headers[name]).map(name => name + ": " + incoming.headers[name]);
        const upstream = connect(port, loopback, () => {
            upstream.write(["GET " + incoming.url + " HTTP/1.1", "host: " + host, "x-forwarded-proto: https", ...lines, "", ""].join("\r\n"));
            upstream.write(head);
            socket.pipe(upstream).pipe(socket);
        });
        upstream.on("error", () => socket.destroy());
        upstream.on("close", () => socket.destroy());
        socket.on("close", () => {
            upstream.destroy();
            sockets.delete(socket);
        });
        sockets.set(socket, authorization);
    }

    return traffic;
}
