"""One local, supervised private check. Never a daemon or a general runner."""

import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import select
import signal
import stat
import sys
import termios
import time
import tty


ROOT = Path("/opt/intercord-stage")
ADMIN = 0
NODE = ROOT / "node-v24.24.0"
WORKER = ROOT / "src/privateStageWorker.mjs"
WORKER_SHA256 = "36349fe200abf7ce81740903f263eb312ad49e53fe810efc45afb59b68a732c6"


def require(condition):
    if not condition:
        raise ValueError()


def prctl(option, value):
    require(ctypes.CDLL(None).prctl(option, value, 0, 0, 0) == 0)


def stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink, info.st_uid,
            info.st_gid, info.st_size, info.st_ctime_ns, info.st_mtime_ns)


def digest(fd):
    with os.fdopen(fd, "rb", closefd=False) as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write(fd, data):
    require(os.write(fd, data) == len(data))


def worker(parent, binary, descriptors, mode):
    try:
        prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG, including a wedged JS runtime
        require(os.getppid() == parent)
        os.setsid()

        # Every descriptor opened here is close-on-exec. Copy out of the
        # destination range first; only the final 0..5 or 0..8 survive.
        copies = [fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 16) for fd in [binary, *descriptors]]
        for number, source in enumerate(copies[1:]):
            os.dup2(source, number, inheritable=True)
        os.execve(copies[0], [str(NODE), str(WORKER), mode], {})
    finally:
        os._exit(1)


class Check:
    def __init__(self):
        self.pins = {}
        self.pid = self.terminal = self.reply = self.saved = None
        self.stopped = self.showing = False
        self.now = time.monotonic()
        self.wall = time.time()
        self.offset = self.wall - self.now
        self.deadline = self.now + 10

    def stop(self, *_):
        self.stopped = True

    def pin(self, path, owner, mode, limit=None):
        info = path.lstat()
        require(info.st_uid == owner and stat.S_IMODE(info.st_mode) == mode)
        if limit:
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= limit)
        else:
            require(stat.S_ISDIR(info.st_mode))
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        self.pins[path] = stamp(info)
        require(stamp(os.fstat(fd)) == self.pins[path])
        return fd

    def current(self):
        now, wall = time.monotonic(), time.time()
        require(not self.stopped and self.now <= now < self.deadline and self.wall <= wall)
        require(abs(wall - now - self.offset) <= 2)
        self.now, self.wall = now, wall
        for path, expected in self.pins.items():
            require(stamp(path.lstat()) == expected)
        if self.terminal is not None:
            self.check_terminal()
            if self.saved is not None:
                require(termios.tcgetattr(self.terminal) == self.raw)

    def check_terminal(self):
        fd = self.terminal
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and info.st_mode == (stat.S_IFCHR | 0o600))
        require(os.tcgetpgrp(fd) == os.getpgrp() == os.getpid() == os.getsid(0))
        require(os.get_terminal_size(fd).columns >= 72)

    def wait(self, wanted=None):
        # Any bytes *or EOF* on the wrong channel are terminal. Do not
        # pre-buffer a future approval, check command or passing result.
        channels = {self.terminal, self.reply, wanted} - {None}
        while True:
            self.current()
            events = select.select(list(channels), [], [], 0 if wanted is None else 0.1)[0]
            if events or wanted is None:
                require(events == ([] if wanted is None else [wanted]))
                self.current()
                return

    def terminal_setup(self):
        info = os.fstat(0)
        require(all(os.path.samestat(info, os.fstat(fd)) for fd in (1, 2)))
        path = os.ttyname(0)
        require(re.fullmatch(r"/dev/pts/[0-9]+", path))
        self.terminal = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NOCTTY | os.O_NONBLOCK)
        require(os.path.samestat(info, os.fstat(self.terminal)))
        self.current()
        self.saved = tty.setraw(self.terminal, termios.TCSANOW)
        self.raw = termios.tcgetattr(self.terminal)
        self.wait()

    def approve(self, prompt, answer, command):
        self.wait()
        write(self.terminal, prompt)
        received = b""
        while not received.endswith((b"\r", b"\n")):
            self.wait(self.terminal)
            chunk = os.read(self.terminal, len(answer) + 2)
            require(chunk)
            received += chunk
            require(answer.startswith(received) or received in (answer + b"\r", answer + b"\n"))
        self.wait()
        write(self.commands, command)

    def receive(self, fd, count):
        self.wait(fd)
        data = os.read(fd, count + 1)
        require(len(data) == count)
        return data

    def operator(self, ready, summary):
        require(self.receive(ready, 1) == b"\x01")
        self.receive(ready, 0)
        self.deadline = min(self.limit, self.now + 60)
        self.approve(summary + (
            b"Open the sign-in site in your browser and sign in through Access first.\r\n"
            b"Continuing will let you test real Discord authorization.\r\n"
            b"The private checker discards your Discord ID. No host session or join.\r\n"
            b"Type approve then Enter within 60 seconds. Input hidden; other keys stop.\r\n"
        ), b"approve", b"\x01")
        self.deadline = min(self.limit, self.now + 120)
        handle = self.receive(self.reply, 43)
        require(re.fullmatch(rb"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", handle))
        self.showing = True
        self.approve((
            b"Use this only in the pairing form at /pair. Review before consent.\r\n"
            b"Type check then Enter after the browser finishes. Up to two minutes.\r\n"
            b"One-use handle: "
        ) + handle, b"check", b"\x02")
        require(self.receive(self.reply, 1) == b"\x01")
        self.receive(self.reply, 0)
        self.reply = None

    def run(self):
        require(sys.platform == "linux" and len(sys.argv) == 2)
        mode = sys.argv[1]
        require(mode in ("readiness", "operator-check"))
        active = mode == "operator-check"
        script = ROOT / "src/private_stage_console.py"
        require(sys.orig_argv == ["/usr/bin/python3", "-I", "-S", "-B", str(script), mode])
        # Check exec-time bytes: CPython can add LC_CTYPE after startup.
        with open("/proc/self/environ", "rb", buffering=0) as environment:
            require(not environment.read(1))
        require(sorted(os.listdir("/proc/self/fd")) == ["0", "1", "2", "3"])  # includes enumeration FD
        uid, gid = os.getuid(), os.getgid()
        require(uid and gid and os.getresuid() == (uid,) * 3 and os.getresgid() == (gid,) * 3)
        require(set(os.getgroups()) <= {gid} and not signal.pthread_sigmask(signal.SIG_BLOCK, set()))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        prctl(38, 1)  # PR_SET_NO_NEW_PRIVS
        status = Path("/proc/self/status").read_text()
        for field in ("CapInh", "CapPrm", "CapEff", "CapAmb", "TracerPid"):
            require(re.search(rf"^{field}:\s+0+$", status, re.MULTILINE))
        os.umask(0o077)
        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
        signal.signal(signal.SIGALRM, signal.SIG_DFL)
        for event in (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT,
                      signal.SIGTERM, signal.SIGTSTP, signal.SIGCONT):
            signal.signal(event, self.stop)
        # The launcher requires >181 s of lease before binding. Stay inside
        # that minimum, including clock tolerance, status, EOF and child exit.
        self.limit = self.now + (178 if active else 10)
        signal.alarm(179 if active else 11)

        if active:
            self.terminal_setup()
        else:
            require(all(os.readlink(f"/proc/self/fd/{fd}") == "/dev/null" for fd in range(3)))
        null = os.open("/dev/null", os.O_RDWR | os.O_NOFOLLOW)
        for fd in range(3):
            os.dup2(null, fd)

        os.chdir(ROOT)
        require(Path.cwd() == ROOT)
        fcntl.flock(self.pin(ROOT, ADMIN, 0o555), fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.pin(ROOT / "src", ADMIN, 0o555)
        self.pin(script, ADMIN, 0o444, 65536)
        require(digest(self.pin(WORKER, ADMIN, 0o444, 65536)) == WORKER_SHA256)
        binary = self.pin(NODE, ADMIN, 0o555, 256 << 20)
        policy = self.pin(ROOT / "runtime.pin", ADMIN, 0o444, 128)
        require(os.pread(policy, 128, 0) == f"{uid}:{gid}:{digest(binary)}\n".encode())

        inputs = ROOT / "inputs"
        self.pin(inputs, uid, 0o500)
        manifest = self.pin(inputs / (mode + ".json"), uid, 0o400, 4096)
        cert = self.pin(inputs / "cert.pem", uid, 0o400, 65536)
        key = self.pin(inputs / "key.pem", uid, 0o400, 65536)
        descriptors = [null, null, null, manifest, cert, key]
        config = json.loads(os.pread(manifest, 4096, 0).decode())
        require(config["mode"] == mode)
        if active:
            target = config["destination"]
            fields = {"Sign-in": config["loginOrigin"], "Operator": target["origin"],
                      "Community": target["name"], "Domain": target["domain"], "ID": target["communityId"]}
            for value in fields.values():
                require(isinstance(value, str) and value.isprintable() and value.strip() == value)
            summary = "".join(f"{label}: {json.dumps(value)}\r\n" for label, value in fields.items()).encode()
            pipes = os.O_NONBLOCK | os.O_CLOEXEC
            reader, self.commands = os.pipe2(pipes)
            self.reply, writer = os.pipe2(pipes)
            ready, notice = os.pipe2(pipes)
            descriptors.extend([reader, writer, notice])

        self.wait()
        parent = os.getpid()
        self.pid = os.fork()
        if self.pid == 0:
            worker(parent, binary, descriptors, mode)
        if active:
            for fd in (reader, writer, notice):
                os.close(fd)
            self.operator(ready, summary)
        self.wait(os.pidfd_open(self.pid))
        pid, status = os.waitpid(self.pid, os.WNOHANG)
        require(pid == self.pid)
        self.pid = None
        require(status == 0)
        self.wait()

    def finish(self):
        if self.pid:
            signal.alarm(2)
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        if self.saved is not None:
            self.check_terminal()
            try:
                if self.showing:
                    write(self.terminal, b"\r" + b" " * 60 + b"\r")
            finally:
                termios.tcsetattr(self.terminal, termios.TCSANOW, self.saved)
                self.saved = None


if __name__ == "__main__":
    check = Check()
    try:
        try:
            check.run()
        finally:
            check.finish()
        check.wait()
        if check.terminal is not None:
            write(check.terminal, b"Check passed. No host session created.\r\n")
        check.current()
    except BaseException:
        os._exit(1)
    os._exit(0)
