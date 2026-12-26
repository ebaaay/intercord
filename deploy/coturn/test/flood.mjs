// flood.mjs DIRECTORY ADDRESS   One member who opens every relay they can and
// sends as fast as possible through all of them, until this process is stopped.
import { readFileSync } from "node:fs";
import { TurnClient } from "./turn-client.mjs";

const [dir, localAddress] = process.argv.slice(2);
const credential = JSON.parse(readFileSync(`${dir}/credentials.json`)).crowd.at(-1);
const relays = [];
for (let i = 0; i < 24; i++) {
    const turn = await TurnClient.open({ host: "10.99.1.1", port: 3478, transport: "udp", localAddress });
    if ((await turn.allocate(credential)).code !== 0 || await turn.permit("10.213.77.2") !== 0) process.exit(1);
    relays.push(turn);
}
const text = `flood${"-".repeat(995)}`;
setInterval(() => relays.forEach(turn => { for (let i = 0; i < 10; i++) turn.send("10.213.77.2", 9000, text); }), 20);
console.log("flooding");
