// One synthetic attempt per pipe: at most 16 small ASCII lines in each direction.
// Check the limit as bytes arrive, before collecting a whole line or splitting it.
export async function* frames(input) {
    let line = "", count = 0;
    for await (const chunk of input) {
        for (const byte of chunk) {
            if (byte === 10) {
                if (++count > 16 || !/^[a-z]{1,8}(?: [\w-]{1,43}){0,2}$/.test(line)) throw new Error("Invalid frame");
                yield line;
                line = "";
            } else {
                if (line.length >= 96 || byte < 32 || byte > 126) throw new Error("Invalid frame");
                line += String.fromCharCode(byte);
            }
        }
    }
    if (line) throw new Error("Invalid frame");
}
