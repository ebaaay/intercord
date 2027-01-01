// Sits between the gateway and the SFU, as the gateway's user, and passes everything on unchanged. It tells the harness
// each grant that went by, and can ask the SFU something itself, as somebody would who got hold of an old grant.
//   tap.mjs LISTEN SFU-SOCKET   requests come in on standard input and everything else goes out, one JSON object a line
import { chmodSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";

const [listen, target] = process.argv.slice(2);
// The gateway counts from 0, so none of its own requests has such a number.
const MINE = 2 ** 52;
const tell = line => process.stdout.write(JSON.stringify(line) + "\n");
const frame = body => {
    const bytes = Buffer.from(JSON.stringify(body));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(bytes.length);
    return Buffer.concat([head, bytes]);
};
let sfu = null;

// Calls `each` with the raw bytes and the message of every frame.
function read(socket, each) {
    let rest = Buffer.alloc(0);
    socket.on("data", chunk => {
        rest = Buffer.concat([rest, chunk]);
        while (rest.length >= 4 && rest.length >= 4 + rest.readUInt32BE()) {
            const end = 4 + rest.readUInt32BE();
            each(rest.subarray(0, end), JSON.parse(rest.subarray(4, end)));
            rest = rest.subarray(end);
        }
    });
}

rmSync(listen, { force: true });
createServer(gateway => {
    const mine = sfu = connect(target);
    read(gateway, (bytes, message) => {
        if (["open", "renew"].includes(message.type)) tell({ sent: message });
        mine.write(bytes);
    });
    read(mine, (bytes, message) => {
        if (message.id >= MINE) tell({ answer: message });
        else gateway.write(bytes);
    });
    for (const [one, two] of [[gateway, mine], [mine, gateway]]) one.on("error", () => {}).on("close", () => two.destroy());
}).listen(listen, () => {
    chmodSync(listen, 0o600);
    tell({ ready: true });
});
createInterface({ input: process.stdin }).on("line", line => {
    const { id, ...request } = JSON.parse(line);
    sfu.write(frame({ version: 1, id: MINE + id, ...request }));
});
