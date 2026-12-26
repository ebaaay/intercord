import assert from "node:assert/strict";
import { BlockList } from "node:net";
import test from "node:test";
import { DENY_ALL, RANGES, policyProblems, randomAddress } from "../lib/policy.mjs";

const SFU = "10.77.3.2";
const none = () => assert.fail("no file should be read");
const deny = DENY_ALL.map(range => `--denied-peer-ip=${range}`);
const good = ["-n", ...deny, `--allowed-peer-ip=${SFU}`];

test("only a default deny with the SFU as the one exception is right", () => {
    assert.deepEqual(policyProblems(good, SFU, none), []);
    assert.deepEqual(policyProblems(["-n", ...deny, "--allowed-peer-ip", SFU], SFU, none), []);
    const wrong = [
        ["-n", `--allowed-peer-ip=${SFU}`],
        ["-n", deny[0], `--allowed-peer-ip=${SFU}`],
        ["-n", "--denied-peer-ip=10.0.0.0-10.255.255.255", deny[1], `--allowed-peer-ip=${SFU}`],
        ["-n", ...deny],
        ["-n", ...deny, "--allowed-peer-ip=10.77.3.0-10.77.3.255"],
        [...good, "--allowed-peer-ip=100.64.0.0-100.127.255.255"],
        [...good, "--allowed-peer-ip", "1.1.1.1"],
        [...good, "--allowed-peer=1.1.1.1"],
        [...good, "--allow-loopback-peers"]
    ];
    for (const args of wrong) assert.notDeepEqual(policyProblems(args, SFU, none), [], args.join(" "));
});

test("the configuration file counts as much as the command line", () => {
    const file = ["# allowed-peer-ip=9.9.9.9", "use-auth-secret", ...DENY_ALL.map(range => `denied-peer-ip=${range}`), `allowed-peer-ip=${SFU}`];
    const check = (lines, args = ["-c", "/run/turn.conf", "--use-auth-secret"]) => policyProblems(args, SFU, path => {
        assert.equal(path, "/run/turn.conf");
        return lines.join("\n");
    });
    assert.deepEqual(check(file), []);
    for (const line of ["allowed-peer-ip=1.1.1.1", "  allowed-peer-ip   \"1.1.1.1\"", "allow-loopback-peers"]) assert.notDeepEqual(check([...file, line]), [], line);
    assert.notDeepEqual(check(file, ["-c", "/run/turn.conf", "--allowed-peer-ip=1.1.1.1"]), []);
    assert.notDeepEqual(check(file.slice(0, 2)), []);
    // Without a named file, coturn looks for one in places this check does not know.
    for (const args of [good.slice(1), ["-c", "turn.conf", ...good.slice(1)], [...good.slice(1), "-c"]]) assert.notDeepEqual(policyProblems(args, SFU, none), []);
});

test("random addresses stay in their range and differ", () => {
    for (const range of Object.keys(RANGES)) {
        const [base, bits] = range.split("/");
        const block = new BlockList();
        block.addSubnet(base, Number(bits));
        const drawn = Array.from({ length: 200 }, () => randomAddress(range));
        assert.ok(drawn.every(address => block.check(address)), range);
        assert.ok(new Set(drawn).size > 50, range);
    }
});
