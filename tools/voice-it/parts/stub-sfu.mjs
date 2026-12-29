// TEST ONLY. Starts the stub SFU, which admits anyone. services/sfu (15C) replaces this part.
import { createInterface } from "node:readline";
import { deadline } from "../lib/util.mjs";

export const stub = true;

export default function createSfu({ spawnIn, kill, sfu, log }) {
    let child = null;
    let waiting = new Map();
    let next = 0;

    function ask(command) {
        if (!child) return Promise.reject(new Error("the SFU is not running"));
        const id = next += 1;
        return deadline(`SFU ${command.op}`, 5000, new Promise((resolve, reject) => {
            waiting.set(id, { resolve, reject });
            child.stdin.write(JSON.stringify({ id, ...command }) + "\n");
        }));
    }

    return {
        async start() {
            const started = child = spawnIn(sfu.network, process.env.VOICE_IT_STUB_SFU, [`${sfu.address}:40000`], { stdio: ["pipe", "pipe", log("sfu")] });
            started.stdin.on("error", () => {});
            started.on("exit", () => {
                if (child === started) child = null;
                for (const { reject } of waiting.values()) reject(new Error("the SFU stopped"));
                waiting = new Map();
            });
            const lines = createInterface({ input: started.stdout });
            await deadline("SFU start", 5000, new Promise(resolve => lines.once("line", resolve)));
            lines.on("line", line => {
                const { id, error, ...reply } = JSON.parse(line);
                const waiter = waiting.get(id);
                waiting.delete(id);
                if (error) waiter?.reject(new Error(`SFU: ${error}`));
                else waiter?.resolve(reply);
            });
        },
        async kill() { if (child) await kill(child); },
        get pid() { return child?.pid ?? null; },
        // Only the matching signaling part uses this. "hears" and "heard_by" name slots, as in docs/sfu-protocol.md.
        control: {
            admit: (seat, sdp) => ask({ op: "admit", seat, sdp }),
            restart: (seat, sdp) => ask({ op: "restart", seat, sdp }),
            remove: seat => ask({ op: "remove", seat })
        }
    };
}
