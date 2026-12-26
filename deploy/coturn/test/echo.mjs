// echo.mjs LOG ADDRESS...   Answers UDP on port 9000 and records who asked what.
// It also records TCP connections to that port. Two texts are special: it ignores
// "flood", and answers "room" with three seconds of 16 people who talk at once.
import { appendFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";

const [log, ...addresses] = process.argv.slice(2);
// Opus at 96 kbit/s in packets of 20 ms, with the headers and tag of SRTP.
const SPEECH = Buffer.alloc(240 + 46, "s");
function room(socket, from) {
    const start = Date.now();
    let sent = 0;
    const timer = setInterval(() => {
        for (const due = Math.min(150, (Date.now() - start) / 20); sent < due; sent++)
            for (let speaker = 0; speaker < 16; speaker++) socket.send(SPEECH, from.port, from.address);
        if (sent >= 150) clearInterval(timer);
    }, 5);
}
const record = entry => appendFileSync(log, JSON.stringify(entry) + "\n");
for (const address of addresses) {
    createServer(socket => {
        socket.on("error", () => {});
        socket.on("data", data => record({ at: address, from: socket.remoteAddress, tcp: true, text: `${data}`.trim() }));
    }).listen(9000, address);
    const socket = createSocket(address.includes(":") ? { type: "udp6", ipv6Only: true } : "udp4");
    socket.on("message", (data, from) => {
        if (data.subarray(0, 5).equals(Buffer.from("flood"))) return;
        if (`${data}` === "room") return room(socket, from);
        record({ at: address, from: from.address, port: from.port, text: `${data}` });
        // The firewall may refuse the answer. The record above is what counts.
        socket.send(`echo ${data}`, from.port, from.address, () => {});
    });
    socket.bind(9000, address, () => record({ at: address, ready: true }));
}
