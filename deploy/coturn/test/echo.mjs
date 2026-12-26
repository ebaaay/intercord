// echo.mjs LOG ADDRESS...   Answers UDP on port 9000 and records who asked what.
// It also records TCP connections to that port.
import { appendFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";

const [log, ...addresses] = process.argv.slice(2);
const record = entry => appendFileSync(log, JSON.stringify(entry) + "\n");
for (const address of addresses) {
    createServer(socket => {
        socket.on("error", () => {});
        socket.on("data", data => record({ at: address, from: socket.remoteAddress, tcp: true, text: `${data}`.trim() }));
    }).listen(9000, address);
    const socket = createSocket(address.includes(":") ? { type: "udp6", ipv6Only: true } : "udp4");
    socket.on("message", (data, from) => {
        record({ at: address, from: from.address, port: from.port, text: `${data}` });
        // The firewall may refuse the answer. The record above is what counts.
        socket.send(`echo ${data}`, from.port, from.address, () => {});
    });
    socket.bind(9000, address, () => record({ at: address, ready: true }));
}
