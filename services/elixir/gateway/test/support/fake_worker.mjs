// Speaks the storage worker's framing and answers by operation.
let input = Buffer.alloc(0);

function reply(value) {
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    process.stdout.write(Buffer.concat([header, body]));
}

function answer(text) {
    const frame = JSON.parse(text);
    const { op } = frame.command ?? frame;
    if (op === "echo") reply({ ok: true, received: text });
    if (op === "slow") setTimeout(() => reply({ ok: true }), 400);
    if (op === "unavailable" || op === "unknown") reply({ ok: false, error: op });
}

process.stdin.on("data", chunk => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4 && input.length >= 4 + input.readUInt32BE()) {
        const end = 4 + input.readUInt32BE();
        answer(input.subarray(4, end).toString());
        input = input.subarray(end);
    }
});
process.stdin.on("end", () => process.exit());
