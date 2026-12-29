// TEST ONLY. Stands in for the gateway's voice socket (15E). It speaks the real format in both directions through
// the real decoder, but checks no member, lease or grant, and enforces no expiry or rate limit.
import { createHmac, randomBytes } from "node:crypto";
import { parseVoiceSignalJson } from "../../../apps/vencord/plugin/voiceSignal.ts";

export const stub = true;

const LEASE_MS = 60_000;
const id = bytes => randomBytes(bytes).toString("base64url");

export default function createSignaling({ turnSecret, turnUrls }, sfu) {
    const members = new Map();
    const calls = new Map();
    let running = false;
    let starts = 0;

    function memberOf(user) {
        if (!members.has(user)) members.set(user, `m_${id(32)}`);
        return members.get(user);
    }

    class Call {
        #sent = 0;
        #received = 0;
        #work = Promise.resolve();
        #joined = false;
        open = true;
        seat = id(16);
        // The slot of each other member at this seat.
        slots = new Map();
        muted = false;
        deafened = false;

        constructor({ user, send, closed }) {
            Object.assign(this, { user, send, closed, member: memberOf(user) });
        }

        emit(type, fields) {
            if (!this.open) return;
            const text = JSON.stringify({ version: 1, seq: this.#sent += 1, type, ...fields });
            parseVoiceSignalJson(text, "gateway", this.#sent);
            this.send(text);
        }

        ready(resumed) {
            const username = `${Math.floor((Date.now() + LEASE_MS) / 1000)}:${id(16)}`;
            const credential = createHmac("sha1", turnSecret).update(username).digest("base64");
            this.emit("ready", { expires_in_ms: LEASE_MS, resumed, turn: { urls: turnUrls, username, credential, expires_in_ms: LEASE_MS } });
        }

        entryFor(receiver) {
            const slot = receiver === this ? null : receiver.slots.get(this.member) ?? null;
            return { member: this.member, muted: this.muted, deafened: this.deafened, slot };
        }

        announce() {
            for (const call of calls.values()) call.emit("participants", { set: [this.entryFor(call)], left: [] });
        }

        // Without a reason the connection just drops, as when the gateway dies.
        async end(reason) {
            if (!this.open) return;
            if (reason) this.emit("closed", { reason });
            this.open = false;
            if (calls.get(this.user) === this) {
                calls.delete(this.user);
                for (const call of calls.values()) call.emit("participants", { set: [], left: [this.member] });
            }
            this.closed();
            if (running) await sfu.control.remove(this.seat).catch(() => {});
        }

        receive(text) {
            this.#work = this.#work.then(async () => {
                if (!this.open) return;
                const signal = parseVoiceSignalJson(text, "client", this.#received += 1);
                if ((signal.type === "join") === this.#joined) throw new Error("join must come first, and once");
                await this[`on_${signal.type}`](signal);
            }).catch(() => this.end("protocol"));
        }

        async on_join({ muted, deafened }) {
            this.#joined = true;
            // Every call of one user is the same member session here, so "takeover" never matters.
            await calls.get(this.user)?.end("replaced");
            calls.set(this.user, this);
            Object.assign(this, { muted, deafened });
            // This stub holds no seat after a lost connection, so every join gets a new one.
            this.ready(false);
        }

        async on_offer({ sdp }) {
            const { sdp: answer, hears, heard_by: heardBy } = await sfu.control.admit(this.seat, sdp);
            const bySeat = new Map([...calls.values()].map(call => [call.seat, call]));
            for (const { seat, slot } of hears) this.slots.set(bySeat.get(seat)?.member, slot);
            for (const { seat, slot } of heardBy) bySeat.get(seat)?.slots.set(this.member, slot);
            this.emit("answer", { sdp: answer });
            this.emit("participants", { set: [...calls.values()].map(call => call.entryFor(this)), left: [] });
            for (const call of calls.values()) if (call !== this) call.emit("participants", { set: [this.entryFor(call)], left: [] });
        }

        // The SFU learns where a client is from the relay, never from what the client says.
        async on_candidate() {}
        async on_mute({ muted }) { this.muted = muted; this.announce(); }
        async on_deafen({ deafened }) { this.deafened = deafened; this.announce(); }
        async on_renew() { this.ready(true); }
        async on_leave() { await this.end("leave"); }
    }

    return {
        async start() {
            running = true;
            starts += 1;
        },
        // Seats at the SFU live on when the gateway dies, until a new one takes over. Here the SFU forgets them at once.
        async kill() {
            running = false;
            const lost = [...calls.values()];
            await Promise.all(lost.map(call => call.end()));
            await Promise.all(lost.map(call => sfu.control.remove(call.seat).catch(() => {})));
        },
        // Not a process of its own, so this counts the starts instead.
        get pid() { return running ? starts : null; },
        connect({ user, send, closed }) {
            if (!running) {
                queueMicrotask(closed);
                return { receive() {}, close() {} };
            }
            const call = new Call({ user, send, closed });
            return { receive: text => call.receive(text), close: () => void call.end() };
        },
        // Resolves when the SFU has acknowledged that the seat is gone.
        async remove(user) {
            const call = calls.get(user);
            if (!call) throw new Error(`${user} has no seat`);
            await sfu.control.remove(call.seat);
            void call.end("authority");
        }
    };
}
