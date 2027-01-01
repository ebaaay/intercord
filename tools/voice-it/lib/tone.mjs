// A sine wave for Chromium's fake microphone. The harness of Vesktop in tools/client-harness uses it too.
import { writeFileSync } from "node:fs";

// Chromium clicks when it starts the file again, so the tone outlasts the run.
const TONE_SECONDS = 300;
const TONE_RATE = 16_000;
export function writeTone(file, hz) {
    const count = TONE_SECONDS * TONE_RATE;
    const data = Buffer.alloc(44 + count * 2);
    data.write("RIFF", 0);
    data.writeUInt32LE(36 + count * 2, 4);
    data.write("WAVEfmt ", 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(TONE_RATE, 24);
    data.writeUInt32LE(TONE_RATE * 2, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write("data", 36);
    data.writeUInt32LE(count * 2, 40);
    for (let at = 0; at < count; at += 1) data.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * hz * at / TONE_RATE)), 44 + at * 2);
    writeFileSync(file, data);
}
