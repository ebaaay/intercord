"""Linux-only process and PTY rehearsal. No network, real keys or installed service."""

import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import select
import shutil
import signal
import tempfile
import termios
import time
import unittest


IDENTITY = Path(__file__).resolve().parent.parent
PYTHON = "/usr/bin/python3"

# In the disposable installation only, replace the network-facing launcher
# with a deterministic pipe peer. The actual worker CLI and its checks run.
FAKE = """
import fs from "node:fs";
export async function launchPrivateStaging({mode, destination, input, output, signal}) {
    if (process.getuid() === 0 || Object.keys(process.env).length) throw new Error();
    if (mode === "readiness") return {ready: true};
    const scenario = destination.communityId;
    // The worker can see a successful write and still deliver a damaged
    // transcript. Check the wire byte independently of the clean exit.
    if (scenario === "wire") {
        const write = fs.writeSync;
        fs.writeSync = (fd, data, ...args) =>
            write(fd, fd === 7 && data.length === 1 ? Buffer.of(0) : data, ...args);
    }
    if (scenario === "startup") fs.writeSync(8, Buffer.of(1));
    if (scenario === "early") fs.writeSync(7, Buffer.of(1));
    const completed = new Promise(resolve => {
        signal.addEventListener("abort", () => resolve(false));
        let sent = false;
        input.on("data", bytes => {
            if (bytes.length !== 1 || bytes[0] !== (sent ? 2 : 1)) return resolve(false);
            if (!sent) {
                sent = true;
                if (scenario === "partial") {
                    fs.writeSync(7, Buffer.alloc(12, 65));
                    return resolve(false);
                }
                output.write(Buffer.alloc(43, scenario === "encoding" ? 66 : 65));
                if (scenario === "premature") fs.writeSync(7, Buffer.of(1));
                return;
            }
            if (scenario === "missing") return resolve(true);
            output.write(Buffer.of(scenario === "denied" ? 0 : 1));
            if (scenario === "trailing") fs.writeSync(7, Buffer.of(1));
            if (scenario === "unclean") process.once("beforeExit", () => { process.exitCode = 23; });
            resolve(true);
        });
    });
    return {completed};
}
"""


def install(path, data, mode=0o444):
    path.write_bytes(data)
    path.chmod(mode)


BOUNDARIES = (
    "ambient", "argument", "extra", "shared", "mixed", "background", "small",
    "manifest", "mode", "alias", "link", "digest", "account", "runtime",
    "control", "queued", "typeahead",
)


class Console(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        cls.root = root = Path(directory.name)
        src = root / "src"
        src.mkdir()
        script = (IDENTITY / "src/private_stage_console.py").read_text()
        # Only the installation path and administrator UID differ. This
        # rehearsal needs neither root nor a real /opt installation.
        script = script.replace('ROOT = Path("/opt/intercord-stage")', f"ROOT = Path({str(root)!r})")
        script = script.replace("ADMIN = 0\n", f"ADMIN = {os.getuid()}\n")
        if str(root) not in script:
            raise AssertionError("Fixture installation not isolated")
        cls.entry = src / "private_stage_console.py"
        install(cls.entry, script.encode())
        install(src / "privateStageWorker.mjs", (IDENTITY / "src/privateStageWorker.mjs").read_bytes())
        install(src / "privateStagingLauncher.mjs", FAKE.encode())
        node = root / "node-v24.24.0"
        shutil.copyfile(shutil.which("node"), node)
        node.chmod(0o555)
        with node.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        cls.policy = f"{os.getuid()}:{os.getgid()}:{digest}\n".encode()
        install(root / "runtime.pin", cls.policy)
        cls.inputs = root / "inputs"
        cls.inputs.mkdir()
        src.chmod(0o555)
        root.chmod(0o555)

    @classmethod
    def tearDownClass(cls):
        for directory in [cls.root, cls.inputs, cls.root / "src"]:
            directory.chmod(0o700)

    def exercise(self, scenario, mode="operator-check"):
        active = mode == "operator-check"
        config = dict(mode=mode, issuer="https://team.example", audience="a" * 64,
                      loginOrigin="https://login.example", certSha256="b" * 64)
        if active:
            config.update(clientId="101", localAddress="127.0.0.1", port=31415,
                          connectorAddresses=["127.0.0.1"], destination=dict(
                              origin="https://chat.example", communityId=scenario,
                              name="Arcade" if scenario != "control" else "Fake\x1b[2J", domain="games.example"))
        self.inputs.chmod(0o700)
        for item in self.inputs.iterdir():
            item.unlink()
        raw = json.dumps(config, separators=(",", ":")).encode() + b"\n"
        install(self.inputs / (mode + ".json"), raw, 0o440 if scenario == "manifest" else 0o400)
        install(self.inputs / "cert.pem", b"synthetic certificate", 0o400)
        key = self.inputs / "key.pem"
        install(key, b"synthetic key", 0o400)
        if scenario == "mode":
            key.chmod(0o640)
        if scenario == "alias":
            key.unlink()
            other = self.inputs / "other"
            install(other, b"other synthetic key", 0o400)
            key.symlink_to(other)
        if scenario == "link":
            os.link(key, self.inputs / "other")
        self.inputs.chmod(0o500)
        pin = self.root / "runtime.pin"
        pin.chmod(0o600)
        policy = self.policy
        if scenario == "digest":
            policy = self.policy[:-65] + b"0" * 64 + b"\n"
        if scenario == "account":
            policy = b"0:" + self.policy.split(b":", 1)[1]
        install(pin, policy, 0o644 if scenario == "runtime" else 0o444)
        master, slave = os.openpty()
        os.fchmod(slave, 0o620 if scenario == "shared" else 0o600)
        termios.tcsetwinsize(slave, (30, 40 if scenario == "small" else 90))
        if scenario in ("queued", "typeahead"):
            os.write(master, b"approve\r" if scenario == "queued" else b"appro")
        null = os.open("/dev/null", os.O_RDWR)
        child = os.fork()
        if child == 0:
            try:
                os.setsid()
                if active and scenario != "background":
                    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
                for fd in range(3):
                    os.dup2(slave if active and (fd != 1 or scenario != "mixed") else null, fd)
                if scenario == "extra":
                    os.dup2(null, 17)
                argv = [PYTHON, "-I", "-S", "-B", str(self.entry), mode]
                if scenario == "argument":
                    argv.append("extra")
                os.execve(PYTHON, argv, {"TEST": "1"} if scenario == "ambient" else {})
            except BaseException:
                os._exit(118)

        os.close(slave)
        os.close(null)
        status = None
        transcript = b""
        started = time.monotonic()
        approved = checked = False
        try:
            while time.monotonic() - started < 4:
                if master is not None and select.select([master], [], [], 0.04)[0]:
                    try:
                        data = os.read(master, 4096)
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        data = b""
                    transcript += data
                    if not data:
                        os.close(master)
                        master = None
                else:
                    time.sleep(0.01)
                if master is not None and b"Type approve" in transcript and not approved:
                    approved = True
                    self.assertTrue(all(word in transcript for word in (
                        b"https://login.example", b"https://chat.example", b"Arcade",
                        b"games.example", scenario.encode(), b"Discord ID", b"Access")))
                    if scenario == "disconnect":
                        os.close(master)
                        master = None
                    elif scenario in ("stop", "interrupt", "hangup"):
                        os.kill(child, {"stop": signal.SIGTERM, "interrupt": signal.SIGINT,
                                        "hangup": signal.SIGHUP}[scenario])
                    elif scenario == "echo":
                        flags = termios.tcgetattr(master)
                        flags[3] |= termios.ECHO
                        termios.tcsetattr(master, termios.TCSANOW, flags)
                    elif scenario == "rotation":
                        key.chmod(0o600)
                    else:
                        answers = {"cancel": b"no\r", "batch": b"approve\rcheck\r"}
                        os.write(master, answers.get(scenario, b"approve\r"))
                if master is not None and b"One-use handle: " in transcript and not checked:
                    self.assertFalse(b"B" * 43 in transcript)
                    self.assertTrue(approved and b"Type check" in transcript)
                    checked = True
                    if scenario == "checkcancel":
                        os.write(master, b"cancel\r")
                    elif scenario == "checkdisconnect":
                        os.close(master)
                        master = None
                    else:
                        os.write(master, b"check\r")
                if status is None:
                    pid, code = os.waitpid(child, os.WNOHANG)
                    if pid:
                        status = os.waitstatus_to_exitcode(code)
                if status is not None and master is None:
                    break
            expected = scenario == "ok"
            self.assertEqual(status, 0 if expected else 1)
            self.assertEqual(b"Check passed" in transcript, active and expected)
            self.assertFalse(b"synthetic key" in transcript or b"Traceback" in transcript)
            if not active or scenario in BOUNDARIES or scenario in ("startup", "early"):
                self.assertFalse(approved or checked)
            elif scenario in ("cancel", "batch", "rotation", "stop", "disconnect", "interrupt",
                              "hangup", "echo", "encoding", "partial", "premature"):
                self.assertTrue(approved and not checked)
            else:
                self.assertTrue(approved and checked)
        finally:
            if status is None:
                os.kill(child, signal.SIGKILL)
                os.waitpid(child, 0)
            if master is not None:
                os.close(master)

    def test_modes(self):
        self.exercise("ok", "readiness")
        self.exercise("ok")

    def test_local_boundaries(self):
        for name in BOUNDARIES:
            with self.subTest(name):
                self.exercise(name)

    def test_operator(self):
        for name in ("cancel", "batch", "disconnect", "rotation", "stop", "interrupt", "hangup",
                     "echo", "checkcancel", "checkdisconnect"):
            with self.subTest(name):
                self.exercise(name)

    def test_worker(self):
        for name in ("startup", "early", "encoding", "partial", "premature",
                     "denied", "wire", "missing", "trailing", "unclean"):
            with self.subTest(name):
                self.exercise(name)


if __name__ == "__main__":
    unittest.main()
