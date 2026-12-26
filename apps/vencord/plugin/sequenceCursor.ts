// Signed opaque page cursors from the member gateway: a prefix, a position and a
// signature that only the gateway can check. Verify the rest before a request.
export const maxSequence = 0x7fffffffffffffffn;
const base64urlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function decodeBase64url(segment: string, bytes: number, error: string) {
    if (segment.length !== Math.ceil(bytes * 8 / 6) || !/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error(error);
    const output = new Uint8Array(bytes);
    let value = 0;
    let bits = 0;
    let index = 0;
    for (const char of segment) {
        value = (value << 6) | base64urlAlphabet.indexOf(char);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            output[index++] = (value >> bits) & 0xff;
            value &= (1 << bits) - 1;
        }
    }
    // Reject noncanonical encodings with nonzero padding bits.
    if (value !== 0) throw new Error(error);
    return output;
}

// Returns the sequence that the next page stays strictly below.
export function parseSequenceCursor(token: unknown, prefix: "mhc1" | "ftc1", error: string): bigint {
    if (typeof token !== "string" || token.length > 128) throw new Error(error);
    const [kind, position, signature, ...rest] = token.split(".");
    if (kind !== prefix || position === undefined || signature === undefined || rest.length) throw new Error(error);
    const payload = decodeBase64url(position, 8, error);
    decodeBase64url(signature, 32, error);
    let sequence = 0n;
    for (const byte of payload) sequence = (sequence << 8n) | BigInt(byte);
    if (sequence < 1n || sequence > maxSequence) throw new Error(error);
    return sequence;
}
