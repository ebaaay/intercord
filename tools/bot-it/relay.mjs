// Stands where the host's web server stands, and cuts the bot's connections on request.
import { once } from "node:events";
import { createServer, request } from "node:http";

const host = "intercord.test";

export async function createRelay(path) {
    const sockets = new Set(), relay = { backend: undefined, cutAt: undefined, cuts: 0, cutAll, close };

    function cutAll() {
        relay.cuts++;
        for (const socket of sockets) socket.destroy();
    }

    // `cutAt` names one moment: "event", "post" or "answer".
    function due(moment) {
        if (relay.cutAt !== moment) return false;
        relay.cutAt = undefined;
        cutAll();
        return true;
    }

    const forward = incoming => {
        const headers = { ...incoming.headers, host, "x-forwarded-proto": "https" };
        return request({ host: "127.0.0.1", port: relay.backend, agent: false, method: incoming.method, path: incoming.url, headers });
    };

    const server = createServer((incoming, outgoing) => {
        const post = incoming.method === "POST";
        if (!relay.backend || post && due("post")) return outgoing.destroy();
        const upstream = forward(incoming);
        upstream.on("error", () => outgoing.destroy());
        upstream.on("response", response => {
            // The host has stored it, and the bot does not hear of it.
            if (post && response.statusCode === 200 && due("answer")) return response.destroy();
            outgoing.writeHead(response.statusCode, response.headers);
            response.pipe(outgoing);
        });
        incoming.pipe(upstream);
    });

    server.on("connection", socket => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
    });

    server.on("upgrade", (incoming, client, head) => {
        if (!relay.backend) return client.destroy();
        const upstream = forward(incoming);
        upstream.on("error", () => client.destroy());
        upstream.on("response", () => client.destroy());
        upstream.on("upgrade", (response, gateway, first) => {
            const lines = Object.entries(response.headers).map(([name, value]) => `${name}: ${value}\r\n`);
            client.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("")}\r\n`);
            const pass = data => {
                if (data.includes("MESSAGE_CREATE") && due("event")) return;
                if (!client.destroyed) client.write(data);
            };
            pass(first);
            gateway.on("data", pass);
            gateway.write(head);
            client.pipe(gateway);
            gateway.on("error", () => client.destroy());
            gateway.on("close", () => client.destroy());
            client.on("close", () => gateway.destroy());
        });
        upstream.end();
    });

    function close() {
        cutAll();
        server.close();
    }

    server.listen(path);
    await once(server, "listening");
    return relay;
}
