// Runs the production SFU in the hosted test networks with synthetic grants.
import { randomBytes, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, chownSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { deadline, until } from "../lib/util.mjs";

export const stub = false;

const origin = "https://voice.example";
const community = "voice-it";
const uid = 65534;

export default function createSfu({ work, sfu, spawnIn, kill, log }) {
    const directory = `${work}/real-sfu`;
    const path = `${directory}/control.sock`;
    const config = `${directory}/config.json`;
    const binary = `${directory}/intercord-sfu`;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicBytes = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const session = randomBytes(32).toString("base64url");
    const claims = new Map();
    let socket, child, next = 0, fence = 0;
    const waiting = new Map();

    mkdirSync(directory, { mode: 0o700 });
    copyFileSync(process.env.VOICE_IT_REAL_SFU_BIN, binary);
    chmodSync(binary, 0o755);
    writeFileSync(config, JSON.stringify({
        version: 1, socket: path, gateway_uid: process.getuid(),
        media: `${sfu.address}:40000`, relay: sfu.host,
        communities: [{ origin, community, public_key: publicBytes.toString("base64url") }]
    }), { mode: 0o644 });
    chownSync(directory, uid, uid);

    function ask(type, fields) {
        if (!socket || socket.destroyed) return Promise.reject(new Error("the SFU control link is closed"));
        const id = next += 1;
        const body = Buffer.from(JSON.stringify({ version: 1, type, id, ...fields }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(body.length);
        const reply = new Promise((resolve, reject) => { waiting.set(id, { resolve, reject }); });
        socket.write(Buffer.concat([header, body]));
        return deadline(`SFU ${type}`, 5000, reply).finally(() => waiting.delete(id));
    }

    async function link() {
        const stream = socket = connect(path);
        let buffer = Buffer.alloc(0);
        const hello = new Promise((resolve, reject) => {
            stream.on("error", reject);
            stream.on("close", () => {
                if (socket !== stream) return;
                for (const request of waiting.values()) request.reject(new Error("the SFU control link closed"));
            });
            stream.on("data", chunk => {
                buffer = Buffer.concat([buffer, chunk]);
                while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE()) {
                    const length = buffer.readUInt32BE();
                    const message = JSON.parse(buffer.subarray(4, 4 + length));
                    buffer = buffer.subarray(4 + length);
                    if (message.type === "hello") resolve(message);
                    const pending = waiting.get(message.id);
                    if (message.type === "refused") pending?.reject(new Error(`SFU refused: ${message.code}`));
                    else pending?.resolve(message);
                }
            });
        });
        await deadline("SFU hello", 5000, hello);
        fence = Date.now();
        await ask("close_community", { origin, community, before: fence, keep: [] });
    }

    async function grant(seatId) {
        await until("time past the SFU grant fence", 1000, () => Date.now() > fence, 1);
        const issued = Date.now();
        const data = {
            audience: "intercord-sfu", channel_id: claims.get(seatId).channel_id, community, expires_at: issued + 60_000,
            generation: 1, issued_at: issued, member: claims.get(seatId).member, origin,
            seat: claims.get(seatId).seat, seat_id: seatId, session, version: 2
        };
        const payload = `icvg2.${Buffer.from(JSON.stringify(data)).toString("base64url")}`;
        return `${payload}.${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`;
    }

    return {
        async start() {
            const started = child = spawnIn(sfu.network, "setpriv", [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups",
                binary, config], { stdio: ["ignore", "ignore", log("sfu")] });
            await until("SFU control socket", 5000, async () => {
                if (started.exitCode !== null) throw new Error(`SFU exited ${started.exitCode}`);
                try { await link(); return true; } catch (error) {
                    if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
                    return false;
                }
            });
        },
        async kill() { if (child) await kill(child); },
        get pid() { return child?.pid ?? null; },
        control: {
            async admit(seat, sdp, { channel_id, member, seat: kind, muted, deafened }) {
                claims.set(seat, { channel_id, member, seat: kind });
                const reply = await ask("open", { origin, community, channel_id, grant: await grant(seat), muted, deafened, sdp });
                const slots = entries => entries.map(({ seat_id, slot }) => ({ seat: seat_id, slot }));
                return { sdp: reply.sdp, hears: slots(reply.hears), heard_by: slots(reply.heard_by) };
            },
            restart: (seat_id, sdp) => ask("restart", { seat_id, sdp }),
            async renew(seat_id) { await ask("renew", { seat_id, grant: await grant(seat_id) }); },
            set: (seat_id, muted, deafened) => ask("set", { seat_id, muted, deafened }),
            async remove(seat_id) { await ask("close", { seat_id }); claims.delete(seat_id); }
        }
    };
}
