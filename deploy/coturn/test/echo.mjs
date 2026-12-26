// echo.mjs LOG ADDRESS...   Answers UDP on port 9000 and records who asked what.
import { appendFileSync } from "node:fs";
import { createSocket } from "node:dgram";

const [log, ...addresses] = process.argv.slice(2);
for (const address of addresses) {
    const socket = createSocket(address.includes(":") ? { type: "udp6", ipv6Only: true } : "udp4");
    socket.on("message", (data, from) => {
        appendFileSync(log, JSON.stringify({ at: address, from: from.address, port: from.port, text: `${data}` }) + "\n");
        // The firewall may refuse the answer. The record above is what counts.
        socket.send(`echo ${data}`, from.port, from.address, () => {});
    });
    socket.bind(9000, address, () => appendFileSync(log, JSON.stringify({ at: address, ready: true }) + "\n"));
}
