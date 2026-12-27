// Run only by units.sh: once as the service's user without the unit, where all
// of this works, and once in place of the service, inside its sandbox.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";

const works = [];
async function attempt(name, run) {
    try {
        await run();
        works.push(name);
    } catch {}
}
async function listen(path) {
    const server = createServer().listen(path);
    await once(server, "listening");
    server.close();
}
async function reach(options) {
    const socket = connect({ timeout: 3000, ...options });
    socket.once("timeout", () => socket.destroy(new Error("timeout")));
    await once(socket, "connect");
    socket.destroy();
}
await attempt("write next to the program", () => {
    writeFileSync("/opt/intercord-id/probe-folder/file", "x");
    rmSync("/opt/intercord-id/probe-folder/file");
});
await attempt("run another program", () => execFileSync("/usr/bin/id"));
for (const folder of ["/tmp", "/var/tmp", "/dev/shm"]) {
    await attempt("run a program from " + folder, () => {
        const program = folder + "/intercord-probe";
        copyFileSync("/usr/bin/true", program);
        try { execFileSync(program); } finally { rmSync(program); }
    });
}
await attempt("list /var/lib", () => readdirSync("/var/lib"));
await attempt("list /home", () => readdirSync("/home/probe"));
await attempt("see other processes", () => readFileSync("/proc/1/comm"));
await attempt("read about the kernel", () => readFileSync("/proc/sys/kernel/core_pattern"));
await attempt("reach a link-local address", () => reach({ host: "169.254.7.7", port: 4445 }));
await attempt("use the system bus", () => reach({ path: "/run/dbus/system_bus_socket" }));
await attempt("listen on its socket", () => listen("/run/intercord-id/probe.sock"));
const status = Object.fromEntries(readFileSync("/proc/self/status", "utf8").trim().split("\n").map(line => line.split(":\t")));
const { NoNewPrivs, Seccomp, CapBnd } = status;
console.error("probe " + JSON.stringify({
    works, NoNewPrivs, Seccomp, CapBnd, dump: Number("0x" + readFileSync("/proc/self/coredump_filter", "utf8").trim()),
    environment: Object.keys(process.env).length
}));
