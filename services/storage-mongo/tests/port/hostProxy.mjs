// The host's TLS proxy in the desktop tests. It records what clients send.
import { request } from "node:http";

const loopback = "127.0.0.1";

export const encode = (text, encoding) => Buffer.from(text).toString(encoding);

export const hostHeaders = host => ({host, "x-forwarded-proto": "https"});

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
    // `liveSockets` counts the live sockets that Phoenix accepted.
    // `block` cuts one bearer's client off until `unblock`, or only its live sockets.
    const traffic = { received, credentials, ended: undefined, backend: undefined, liveSockets: 0, handler, upgrade, block, unblock };
    const blocked = new Map(), sockets = new Map();

    function block(authorization, onlyLive = false) {
        blocked.set(authorization, onlyLive ? "live" : "all");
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
        if (blocked.get(incoming.headers.authorization) === "all") return outgoing.destroy();
        const headers = hostHeaders(host);
        for (const name of ["authorization", "content-type", "content-length", "intercord-profile"]) {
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

    // The live socket. Without it a client only polls, which would hide a change
    // that never reached the socket.
    function upgrade(incoming, client, head) {
        const port = traffic.backend;
        client.on("error", () => client.destroy());
        if (!port || incoming.headers.host !== host || !/^\/v1\/communities\/[\w-]+\/channels\/live(?:\?|$)/.test(incoming.url)) {
            client.destroy();
            return;
        }
        record(incoming);
        const { authorization } = incoming.headers;
        if (blocked.has(authorization)) return client.destroy();
        sockets.set(client, authorization);
        client.on("close", () => sockets.delete(client));
        const headers = hostHeaders(host);
        for (const name of ["authorization", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version"]) {
            if (incoming.headers[name]) headers[name] = incoming.headers[name];
        }
        const upstream = request({ host: loopback, port, agent: false, headers, path: incoming.url });
        upstream.on("error", () => client.destroy());
        upstream.on("response", () => client.destroy());
        upstream.on("upgrade", (response, server, first) => {
            traffic.liveSockets++;
            const lines = Object.entries(response.headers).map(([name, value]) => name + ": " + value);
            client.write("HTTP/1.1 101 Switching Protocols\r\n" + lines.join("\r\n") + "\r\n\r\n");
            client.write(first);
            server.write(head);
            server.on("error", () => client.destroy());
            server.on("close", () => client.destroy());
            client.on("close", () => server.destroy());
            server.pipe(client).pipe(server);
        });
        upstream.end();
    }

    return traffic;
}
