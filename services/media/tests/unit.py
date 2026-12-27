#!/usr/bin/env python3
"""Runs the real systemd unit: unit.py --disposable-machine <directory of samples>

Installs the release program with the commands in README.md, so those have to be complete.
Needs root and installs files and a group, so it is for a CI machine only.
`write_samples` in thumbnail.rs makes the samples.
"""
import grp
import json
import os
import pathlib
import re
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[3]
README = ROOT / "services/media/README.md"
SYSTEM = pathlib.Path("/etc/systemd/system")
LIBRARY = pathlib.Path("/usr/local/lib/intercord")
SOCKET = "/run/intercord-media.sock"
HIDDEN = "/etc/media-probe"
MEMORY_MAX = 512 * 1024 * 1024
HEADER = b'{"version":1}'

# Samples that must give a thumbnail. The other ones may be refused, but always with an answer.
VALID = {
    "photo.jpg", "progressive.jpg", "cmyk.jpg", "clear.png", "clear.webp", "deep.png",
    "animated.webp",
}

# Asks the decoder for far more memory than the unit allows.
TOO_COSTLY = "tables.webp"
READY = {"version": 1, "status": "ready"}

# What PrivateDevices leaves.
HARMLESS_DEVICES = {
    "char", "core", "fd", "full", "hugepages", "log", "mqueue", "null", "ptmx", "pts", "random",
    "shm", "stderr", "stdin", "stdout", "tty", "urandom", "zero",
}

# Runs in place of the program, inside the same sandbox, and tries what it must not do.
PROBE = r"""
import ctypes, json, os, resource, socket, sys

report = {"uid": os.getuid(), "done": []}
def attempt(name, action):
    try:
        action()
        report["done"].append(name)
    except OSError:
        pass
def write(path):
    with open(path, "w") as file:
        file.write("x")
def io_uring(number):
    # Without the filter the kernel gets this far and complains about the arguments.
    library = ctypes.CDLL(None, use_errno=True)
    if library.syscall(number, 0, 0, 0, 0, 0, 0) >= 0 or ctypes.get_errno() != 1:
        return
    raise PermissionError
for number in (425, 426, 427):
    attempt(f"io_uring {number}", lambda: io_uring(number))
attempt("read hidden file", lambda: open(sys.argv[1]).read())
attempt("read users", lambda: open("/etc/passwd").read())
attempt("list /var", lambda: os.listdir("/var/lib"))
attempt("list /home", lambda: os.listdir("/home"))
for folder in ("/etc", "/tmp", "/dev/shm", "/usr/lib", "/"):
    attempt("write to " + folder, lambda: write(folder + "/media-probe"))
for family in ("AF_INET", "AF_INET6", "AF_UNIX", "AF_NETLINK"):
    attempt(family, lambda: socket.socket(getattr(socket, family), socket.SOCK_DGRAM))
def write_text(path, text):
    with open(path, "w") as file:
        file.write(text)
attempt("lower its OOM score", lambda: write_text("/proc/self/oom_score_adj", "0"))
attempt("change the kernel", lambda: write_text("/proc/sys/kernel/domainname", "x"))
attempt("read the kernel", lambda: open("/proc/meminfo").read())
attempt("read process 1", lambda: open("/proc/1/cmdline").read())
if report["uid"] != 0:
    report["oom"] = open("/proc/self/oom_score_adj").read().strip()
    report["dump"] = open("/proc/self/coredump_filter").read()
    report["dump size"] = resource.getrlimit(resource.RLIMIT_CORE)
    names = os.listdir("/proc")
    report["proc"] = [name for name in names if name != str(os.getpid())]
    report["sys read-only"] = bool(os.statvfs("/sys").f_flag & os.ST_RDONLY)
    report["interfaces"] = os.listdir("/sys/class/net")
    report["dev"] = sorted(os.listdir("/dev"))
    # Everything it can see, apart from the system libraries and what the kernel provides.
    skip = {"/dev", "/lib", "/lib64", "/proc", "/sys", "/usr/lib", "/usr/lib64", "/usr/bin"}
    report["files"] = []
    for folder, folders, files in os.walk("/"):
        folders[:] = [name for name in folders if os.path.join(folder, name) not in skip]
        for name in files:
            path = os.path.join(folder, name)
            report["files"].append([path, os.stat(path).st_size])
print(json.dumps(report), flush=True)
"""


def run(*command):
    subprocess.run(command, check=True)


def frame(data):
    return struct.pack(">I", len(data)) + data


def talk(data):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(20)
        client.connect(SOCKET)
        try:
            if data and not client.recv(1, socket.MSG_PEEK):
                return b""
            client.sendall(data)
        except (BrokenPipeError, ConnectionResetError):
            pass
        answer = b""
        try:
            while part := client.recv(65536):
                answer += part
        except ConnectionResetError:
            pass
    return answer


def frames(answer):
    out = []
    while answer:
        length = struct.unpack(">I", answer[:4])[0]
        out.append(answer[4 : 4 + length])
        answer = answer[4 + length :]
    return out


def ask(image):
    """Returns None if the unit accepted the request and then gave no result."""
    # As in README.md: every 100 milliseconds for 20 seconds.
    for _ in range(200):
        out = frames(talk(frame(HEADER) + frame(image)))
        if out:
            break
        # The process of the last request has not left yet, so nobody saw this one.
        time.sleep(0.1)
    assert json.loads(out.pop(0)) == READY
    if not out:
        return None
    answer = json.loads(out[0])
    if answer["status"] == "ok":
        assert len(out) == 2 and len(out[1]) == answer["length"]
        size = answer["thumbnail"]
        assert max(size["width"], size["height"]) <= 512
    else:
        assert len(out) == 1
    return answer


def install():
    """Does what README.md says, word for word, on a machine without the group."""
    assert "intercord" not in [group.gr_name for group in grp.getgrall()]
    text = README.read_text().split("## Install")[1].split("\n## ")[0]
    commands = re.search(r"```sh\n(.*?)```", text, re.DOTALL).group(1)
    start = re.search(r"`(systemctl enable --now [^`]*)`", text).group(1)
    print(commands + start, flush=True)
    subprocess.run(["bash", "-euxc", commands + start], check=True, cwd=ROOT)
    run("systemd-analyze", "verify", str(SYSTEM / "intercord-media.socket"))
    (LIBRARY / "probe.py").write_text(PROBE)
    # Readable by everyone, so only the sandbox can hide it.
    pathlib.Path(HIDDEN).write_text("hidden")


def measure(program, sample):
    """Runs the program without the unit, so that the kernel reports what it really used."""
    with tempfile.TemporaryFile() as request, open(os.devnull, "w") as nowhere:
        with open(sample, "rb") as image:
            size = os.fstat(image.fileno()).st_size
            request.write(frame(HEADER) + struct.pack(">I", size))
            shutil.copyfileobj(image, request, 65536)
        request.seek(0)
        started = time.monotonic()
        child = subprocess.Popen([program], stdin=request, stdout=nowhere)
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
        return time.monotonic() - started, usage.ru_maxrss * 1024, child.returncode


def check_samples(program, folder):
    samples = sorted(pathlib.Path(folder).iterdir())
    assert VALID < {sample.name for sample in samples}
    # Measure before anything large enters this process.
    measured = {sample.name: measure(program, sample) for sample in samples}
    for sample in samples:
        seconds, memory, code = measured[sample.name]
        started = time.monotonic()
        answer = ask(sample.read_bytes())
        unit_seconds = time.monotonic() - started
        print(
            f"{sample.name:16} {sample.stat().st_size / 2**20:5.2f} MiB in, {seconds:5.2f} s, "
            f"{memory / 2**20:4.0f} MiB peak, {unit_seconds:5.2f} s in the unit, "
            f"{answer.get('reason', answer['status']) if answer else 'no answer'}",
            flush=True,
        )
        assert code == 0
        if sample.name == TOO_COSTLY:
            assert memory > MEMORY_MAX and answer is None
            journal = subprocess.run(
                ["journalctl", "--no-pager", "-u", "intercord-media@*"],
                check=True, capture_output=True, text=True,
            ).stdout
            assert "oom-kill" in journal
            # Only that request is lost.
            assert ask((pathlib.Path(folder) / "photo.jpg").read_bytes())["status"] == "ok"
            continue
        assert answer
        assert memory < MEMORY_MAX * 0.95
        if sample.name in VALID:
            assert answer["status"] == "ok"


def check_access():
    """Only the group gets in. The user nobody stands for the user of the gateway."""
    connect = f"import socket; socket.socket(socket.AF_UNIX).connect({SOCKET!r})"
    for groups, allowed in (([], False), (["intercord"], True)):
        result = subprocess.run(
            ["/usr/bin/python3", "-I", "-c", connect],
            user="nobody", group="nogroup", extra_groups=groups, capture_output=True, text=True,
        )
        assert (result.returncode == 0) == allowed, result.stderr
        assert allowed or "PermissionError" in result.stderr
    print("access: only with the group intercord")


def check_busy():
    """A caller can tell a busy unit from a bad image."""
    for _ in range(100):
        first = socket.socket(socket.AF_UNIX)
        first.settimeout(5)
        first.connect(SOCKET)
        if first.recv(4):
            break
        first.close()
        time.sleep(0.05)
    assert talk(frame(HEADER) + frame(b"GIF89a")) == b""
    first.close()
    assert ask(b"GIF89a")["reason"] == "unsupported_type"
    print("busy: closed without a ready frame")


def check_sandbox():
    # Outside the sandbox the same calls get past the filter.
    run("sysctl", "-q", "-w", "kernel.io_uring_disabled=0")
    probe = ["/usr/bin/python3", "-I", str(LIBRARY / "probe.py"), HIDDEN]
    outside = json.loads(subprocess.run(probe, check=True, capture_output=True).stdout)
    print("outside:", outside)
    for name in ("io_uring 425", "io_uring 426", "io_uring 427", "read hidden file",
                 "list /var", "list /home", "read the kernel",
                 "read process 1", "lower its OOM score", "AF_INET", "AF_UNIX", "AF_NETLINK", "write to /etc"):
        assert name in outside["done"], name
    drop_in = SYSTEM / "intercord-media@.service.d"
    drop_in.mkdir()
    (drop_in / "probe.conf").write_text(
        f"[Service]\nBindReadOnlyPaths=/usr/bin {LIBRARY}/probe.py\nExecPaths=/usr/bin\n"
        f"ExecStart=\nExecStart={' '.join(probe)}\n"
    )
    run("systemctl", "daemon-reload")
    time.sleep(1)
    inside = json.loads(talk(b""))
    print("inside:", inside)
    assert inside["uid"] != 0
    assert inside["done"] == []
    assert inside["oom"] == "1000"
    # With this limit the kernel makes no dump of a crash.
    assert inside["dump size"] == [1, 1]
    assert int(inside["dump"], 16) == 0
    assert int(pathlib.Path("/proc/self/coredump_filter").read_text(), 16) != 0
    assert set(inside["proc"]) <= {"self", "thread-self"}
    # /sys stays readable, but it does not show the network of the host.
    assert inside["sys read-only"] and inside["interfaces"] == ["lo"]
    assert set(inside["dev"]) <= HARMLESS_DEVICES
    # systemd adds os-release. The private /tmp takes empty files only, and they vanish with it.
    allowed = {
        str(LIBRARY / "intercord-media"), str(LIBRARY / "probe.py"), "/etc/ld.so.cache",
        "/run/host/os-release", "/run/host/.os-release-stage/os-release",
    }
    for path, size in inside["files"]:
        assert path in allowed or (path == "/tmp/media-probe" and size == 0), path


def main():
    if len(sys.argv) != 3 or sys.argv[1] != "--disposable-machine":
        sys.exit(__doc__)
    folder = sys.argv[2]
    try:
        install()
        mode = os.stat(SOCKET)
        assert stat.S_IMODE(mode.st_mode) == 0o660 and mode.st_uid == 0, oct(mode.st_mode)
        assert ask(b"GIF89a")["reason"] == "unsupported_type"
        check_samples(str(LIBRARY / "intercord-media"), folder)
        check_access()
        check_busy()
        check_sandbox()
    except BaseException:
        subprocess.run(["journalctl", "--no-pager", "-n", "60", "-u", "intercord-media*"])
        raise


main()
