// Speaks the storage worker's framing and answers by operation.
import { existsSync } from "node:fs";

// The first argument says how it answers a ping.
const mode = process.argv[2];
let input = Buffer.alloc(0);
let turns = 0;

function reply(value) {
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    process.stdout.write(Buffer.concat([header, body]));
}

function answer(text) {
    const frame = JSON.parse(text);
    const { op } = frame.command ?? frame;
    if (op === "ping")
        reply({
            ok: true,
            origin: "https://intercord.test",
            communityId: mode === "other" ? "d" : "c",
            direct: true,
            ...(mode === "deadlines" && { deadlines: 1 }),
            ...(mode === "icon" && { onboarding: 1 }),
            ...(["icon", "older"].includes(mode) && { messageActions: 1 }),
            ...(mode === "older" && { textThreads: { version: 1 } }),
            // Workers from before bots have this as well.
            discordApi: { version: 1, guildId: "77" },
            ...(mode === "icon" && { communityIcon: 1, voicePictures: 1, messagePins: 1, messagePolls: 1, textThreads: { version: 1, private: 1, rights: 1, messages: 1 }, messageMentions: 1, mentionCounts: 1, expressions: 1, stickers: 1, messageStickers: 1, communityBanner: 1, bots: 1, attachmentDimensions: 1, discordMentions: 1, messageWindow: 1 })
        });
    if (op === "exit") process.exit();
    if (["echo", "voice_admit", "post", "history", "directory", "roles", "read_state", "ownership"].includes(op)) reply({ ok: true, received: text, turn: ++turns });
    // Names the member that the test gave, as the worker does for a sign-in.
    if (["auth", "join", "renew"].includes(op)) {
        const { member, sign_in, active = true } = frame.command ?? frame;
        reply({ ok: true, active, member, ...(sign_in && { sign_in }) });
    }
    if (["icon_set", "banner_set", "sticker_add"].includes(op)) reply({ ok: true, length: text.length });
    if (["size", "icon_get", "banner_get", "discord_messages"].includes(op)) {
        const empty = JSON.stringify({ ok: true, fill: "" }).length;
        reply({ ok: true, fill: "x".repeat((frame.command ?? frame).bytes - empty) });
    }
    if (op === "hold") {
        const { until } = frame.command ?? frame;
        const timer = setInterval(() => {
            if (!existsSync(until)) return;
            clearInterval(timer);
            reply({ ok: true });
        }, 5);
    }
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
