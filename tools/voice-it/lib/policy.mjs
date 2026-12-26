// Reads which peers a running coturn may relay to, from its command line and its configuration file.
import { randomInt } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export const DENY_ALL = ["0.0.0.0-255.255.255.255", "::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"];

// What is wrong with these settings, if anything. Only "deny everything, allow this one address" is right.
export function policyProblems(args, allowed, readFile) {
    const options = args.flatMap((arg, index) => {
        const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
        return match ? [[match[1], match[2] ?? args[index + 1] ?? ""]] : [];
    });
    if (!args.includes("-n")) {
        const file = args[args.lastIndexOf("-c") + 1];
        if (!args.includes("-c") || !isAbsolute(file ?? "")) return ["coturn does not say which configuration file it reads"];
        for (const line of readFile(file).split("\n").map(text => text.trim())) {
            const [, name, value] = /^([^\s=]+)[\s=]*(.*)$/.exec(line) ?? [];
            if (name && !name.startsWith("#")) options.push([name, value.replace(/^"|"$/g, "")]);
        }
    }
    const values = name => options.filter(option => option[0] === name).map(option => option[1]);
    const problems = [];
    // coturn also takes shortened names on its command line, so nothing that starts like these may go unread.
    const odd = options.filter(([name]) => /^(all|den)/.test(name) && !["allowed-peer-ip", "denied-peer-ip"].includes(name));
    if (odd.length) problems.push(`the configuration has ${odd.map(([name]) => name).join(", ")}`);
    if (!DENY_ALL.every(range => values("denied-peer-ip").includes(range))) problems.push("the configuration does not deny every address by default");
    if (values("allowed-peer-ip").join() !== allowed) problems.push(`the configuration allows ${values("allowed-peer-ip").join(", ") || "nothing"} instead of only ${allowed}`);
    return problems;
}

// The settings of the one coturn that runs in this process namespace, whoever started it.
export function runningPolicyProblems(allowed) {
    const servers = readdirSync("/proc").filter(pid => {
        try { return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "turnserver"; } catch { return false; }
    });
    if (servers.length !== 1) return [`${servers.length} coturn processes are running instead of one`];
    const args = readFileSync(`/proc/${servers[0]}/cmdline`, "utf8").split("\0").slice(1, -1);
    return policyProblems(args, allowed, file => readFileSync(file, "utf8"));
}

export const RANGES = {
    "10.0.0.0/8": "private", "172.16.0.0/12": "private", "192.168.0.0/16": "private", "127.0.0.0/8": "loopback",
    "169.254.0.0/16": "link-local", "169.254.169.0/24": "metadata", "100.64.0.0/10": "CGNAT"
};

export function randomAddress(range) {
    const [base, bits] = range.split("/");
    const start = base.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
    const address = start + randomInt(1, 2 ** (32 - Number(bits)) - 1);
    return [24, 16, 8, 0].map(shift => Math.floor(address / 2 ** shift) % 256).join(".");
}
