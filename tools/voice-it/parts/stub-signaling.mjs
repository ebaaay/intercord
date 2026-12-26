// TEST ONLY. Stands in for the gateway's voice socket (15E). It checks no member, lease or grant.
// Client frames go through the real strict decoder. The "ready" frame has no agreed format until 15B.
import { createHmac } from "node:crypto";
import { parseVoiceSignalJson } from "../../../packages/protocol/voice.ts";

export const stub = true;

export default function createSignaling({ turnSecret }, sfu) {
    const seats = new Map();
    let count = 0;

    return {
        async start() {},
        async stop() {},
        connect({ user, turnUrl, send }) {
            const seat = `${user}-${count += 1}`;
            let open = true;
            const reply = frame => { if (open) send(JSON.stringify({ version: 1, ...frame })); };
            const drop = async () => {
                if (seats.get(user) === seat) seats.delete(user);
                await sfu.control.remove(seat).catch(() => {});
            };
            const handle = async signal => {
                if (signal.type === "join") {
                    const username = `${Math.floor(Date.now() / 1000) + 120}:${seat}`;
                    const credential = createHmac("sha1", turnSecret).update(username).digest("base64");
                    reply({ type: "ready", ice_servers: [{ urls: turnUrl, username, credential }] });
                } else if (signal.type === "offer") {
                    seats.set(user, seat);
                    reply({ type: "answer", sdp: await sfu.control.admit(seat, signal.sdp) });
                } else if (signal.type === "leave") await drop();
            };
            return {
                receive(text) {
                    Promise.resolve().then(() => handle(parseVoiceSignalJson(text))).catch(() => reply({ type: "error", code: "failed" }));
                },
                close() { open = false; void drop(); }
            };
        },
        // Resolves when the SFU has acknowledged that the seat is gone.
        async remove(user) {
            const seat = seats.get(user);
            if (!seat) throw new Error(`${user} has no seat`);
            await sfu.control.remove(seat);
            seats.delete(user);
        }
    };
}
