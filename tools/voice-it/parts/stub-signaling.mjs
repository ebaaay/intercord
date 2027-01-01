// TEST ONLY. Stands in for the gateway's voice socket (15E). It speaks the real format in both directions through
// the real decoder and holds a seat whose connection dropped, but checks no member, lease or grant, and enforces no
// expiry or rate limit.
import { createHmac, randomBytes } from "node:crypto";
import { parseVoiceSignalJson } from "../../../apps/vencord/plugin/voiceSignal.ts";

export const stub = true;

const LEASE_MS = 60_000;
const HOLD_MS = 10_000;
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
        #answered = false;
        #hold;
        open = true;
        seat = id(16);
        token = id(32);
        // The slot of each other member at this seat.
        slots = new Map();
        muted = false;
        deafened = false;

        constructor({ user, send, closed }) {
            Object.assign(this, { user, send, closed, member: memberOf(user) });
        }

        emit(type, fields) {
            if (!this.open) return;
            if (this.#hold) return;
            const text = JSON.stringify({ version: 1, seq: this.#sent += 1, type, ...fields });
            parseVoiceSignalJson(text, "gateway", this.#sent);
            this.send(text);
        }

        ready(resumed) {
            const username = `${Math.floor((Date.now() + LEASE_MS) / 1000)}:${id(16)}`;
            const credential = createHmac("sha1", turnSecret).update(username).digest("base64");
            this.emit("ready", { expires_in_ms: LEASE_MS, resumed, resume_token: this.token, turn: { urls: turnUrls, username, credential, expires_in_ms: LEASE_MS } });
        }

        entryFor(receiver) {
            const slot = receiver === this ? null : receiver.slots.get(this.member) ?? null;
            return { member: this.member, muted: this.muted, deafened: this.deafened, slot };
        }

        announce() {
            for (const call of calls.values()) call.emit("participants", { set: [this.entryFor(call)], left: [] });
        }

        // The connection dropped. The seat stays at the SFU for a while, and the others are told nothing.
        lost() {
            if (!this.open || this.#hold) return;
            if (!this.#answered) return void this.end();
            this.#hold = setTimeout(() => void this.end(), HOLD_MS);
            this.#hold.unref();
            this.closed();
        }

        // Another connection of the same member takes over the seat with everything that belongs to it. The client
        // often notices a dead socket first, so this one may still look open. Nothing it sends counts any more.
        #handOver(next) {
            if (this.#hold) clearTimeout(this.#hold);
            else this.#dismiss("replaced");
            this.open = false;
            Object.assign(next, { seat: this.seat, token: this.token, slots: this.slots });
            next.#answered = true;
            calls.set(this.user, next);
        }

        // Closes this connection only. The seat, if there is one, stays.
        #dismiss(reason) {
            if (reason) this.emit("closed", { reason });
            this.open = false;
            this.closed();
        }

        // Without a reason the connection just drops, as when the gateway dies.
        async end(reason) {
            if (!this.open) return;
            if (reason) this.emit("closed", { reason });
            clearTimeout(this.#hold);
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

        async on_join({ channel_id, seat, muted, deafened, resume }) {
            this.#joined = true;
            this.request = { channel_id, member: this.member, seat };
            const earlier = calls.get(this.user);
            if (resume && earlier?.open) {
                if (earlier.request.channel_id !== channel_id || earlier.request.seat !== seat || earlier.token !== resume) return this.#dismiss("replaced");
                if (!earlier.#answered) return this.#dismiss();
                const changed = earlier.muted !== muted || earlier.deafened !== deafened;
                earlier.#handOver(this);
                Object.assign(this, { muted, deafened });
                await sfu.control.set?.(this.seat, muted, deafened);
                if (!this.open) return;
                this.ready(true);
                this.emit("participants", { set: [...calls.values()].map(call => call.entryFor(this)), left: [] });
                this.emit("speaking", { members: [] });
                if (changed) this.announce();
                return;
            }
            // Every call of one user is the same member session here, so "takeover" never matters.
            await calls.get(this.user)?.end("replaced");
            calls.set(this.user, this);
            Object.assign(this, { muted, deafened });
            this.ready(false);
        }

        async on_offer({ sdp }) {
            const restarting = this.#answered;
            const asked = restarting ? sfu.control.restart(this.seat, sdp)
                : sfu.control.admit(this.seat, sdp, { ...this.request, muted: this.muted, deafened: this.deafened });
            const reply = await asked.catch(() => null);
            if (!reply) return this.end("unavailable");
            if (!this.open) {
                // Teardown can reach the SFU before this admission finishes.
                if (!restarting) await sfu.control.remove(this.seat);
                return;
            }
            if (restarting) return this.emit("answer", { sdp: reply.sdp });
            const { sdp: answer, hears, heard_by: heardBy } = reply;
            const bySeat = new Map([...calls.values()].map(call => [call.seat, call]));
            for (const { seat, slot } of hears) this.slots.set(bySeat.get(seat)?.member, slot);
            for (const { seat, slot } of heardBy) bySeat.get(seat)?.slots.set(this.member, slot);
            this.#answered = true;
            this.emit("answer", { sdp: answer });
            this.emit("participants", { set: [...calls.values()].map(call => call.entryFor(this)), left: [] });
            for (const call of calls.values()) if (call !== this) call.emit("participants", { set: [this.entryFor(call)], left: [] });
        }

        // The SFU learns where a client is from the relay, never from what the client says.
        async on_candidate() {}
        on_mute({ muted }) { return this.#set({ muted }); }
        on_deafen({ deafened }) { return this.#set({ deafened }); }
        async #set(flags) {
            Object.assign(this, flags);
            if (this.#answered) await sfu.control.set?.(this.seat, this.muted, this.deafened);
            if (this.open) this.announce();
        }
        async on_renew() { if (this.#answered) await sfu.control.renew?.(this.seat); this.ready(true); }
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
            return { receive: text => call.receive(text), close: () => call.lost() };
        },
        // Leave a no-slot member in the browser's old state so a resume must refresh both lists.
        seedResumeState(user, member) {
            const call = calls.get(user);
            call.emit("participants", { set: [{ member, slot: null, muted: false, deafened: false }], left: [] });
            call.emit("speaking", { members: [member] });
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
